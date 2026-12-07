/**
 * Scenario Parser — LLM-first with minimal heuristic fallback.
 *
 * The parser's job is to understand the user's INTENT and extract
 * structured parameters. It uses the user's dynamically-built model
 * from uploaded documents — no hardcoded patterns or variable maps.
 *
 * Flow:
 *   1. Load the user's model + company context from the DB
 *   2. Check if input needs external research (macro/news events)
 *   3. If so, call Perplexity Search for real-time data
 *   4. If ANTHROPIC_API_KEY is set → use Claude LLM with model-aware prompt + search context
 *   5. Otherwise → basic regex extraction (only explicit numeric patterns)
 *   6. Always returns structured ParsedParameter[] + optional clarification + search context
 */

import { z } from "zod";
import { getApiKey, callClaudeStructured } from "./llmClient.js";
import {
  getWorkspaceModelDefinition,
  describeModelForLLM,
  describeDimensionalModelForLLM,
  type ModelDefinition,
} from "../models/registry.js";
import { isDimensionalModelDefinition, type DimensionalModelDefinition } from "../models/dimensions.js";
import { pool } from "../db/index.js";
import { describeContextForLLM } from "./contextEngine.js";
import type { Scope } from "../middleware/workspace.js";
import { needsExternalSearch, searchPerplexity, isOpenEndedQuestion, isExplicitLeverChange, type SearchResult } from "./searchService.js";
import { reflect, type ReflectionResult } from "./reflectionService.js";
import { logger } from "../logger.js";
import { config } from "../config.js";
import {
  describeContextForLLM as describeScenarioContextForLLM,
  getScenarioContext,
  hydrateScenarioContext,
} from "./scenarioContextService.js";
import { runScenarioReasoning } from "./scenarioReasoningAgent.js";
import type { AgentTraceStep } from "./scenarioReasoningAgent.js";
import { searchDocumentChunksInDb } from "./documentService.js";
import {
  followUpQuestionSchema,
  normalizeFollowUpQuestions,
  describeDriverDependencies,
  type FollowUpQuestion,
} from "./followUpQuestions.js";

export {
  RECOMMENDATION_MIN_CONFIDENCE,
  recommendationEvidenceSchema,
  followUpRecommendationSchema,
  followUpQuestionSchema,
  normalizeFollowUpQuestions,
  describeDriverDependencies,
  type RecommendationEvidence,
  type FollowUpRecommendation,
  type FollowUpQuestion,
} from "./followUpQuestions.js";

const llmParseResponseSchema = z.object({
  parameters: z.array(z.object({
    name: z.string(),
    variable_type: z.string(),
    direction: z.string(),
    magnitude: z.number().default(0),
    unit: z.string().default("percent"),
    scope: z.record(z.string(), z.string()).default({}),
    /** Dimension id → member id for dimensional models (e.g. { region: "emea" }). */
    member_scope: z.record(z.string(), z.string()).optional(),
    confidence: z.number().min(0).max(1).default(0.5),
    suggested_variable_id: z.string().optional(),
  })).default([]),
  clarification_needed: z.string().nullable().optional(),
  follow_up_questions: z.array(followUpQuestionSchema).nullable().optional(),
});

export interface ParsedParameter {
  name: string;
  variable_type: string;
  direction: string;
  magnitude: number;
  unit: string;
  scope: Record<string, string>;
  member_scope?: Record<string, string>;
  confidence: number;
  suggested_variable_id?: string;
}

export type DeltaType = "percent" | "absolute" | "additive";

const DECREASE_DIRECTION_RE = /decreas|declin|drop|reduc|cut|lower|fall|shrink|delay|contract/i;
const INCREASE_DIRECTION_RE = /increas|rais|grow|up|higher|expand|hike/i;
const PERCENT_UNIT_RE = /^(percent|percentage|pct|pp|%|basis_points|bps)s?$/i;
const ABSOLUTE_UNIT_RE = /^(absolute|currency|money|usd|inr|eur|gbp|amount|units?|count)$/i;

/** True when the parsed unit denotes a relative percent (or basis-point) change. */
export function isPercentUnit(unit: string | undefined | null): boolean {
  const u = (unit || "").trim().toLowerCase();
  if (!u) return false;
  if (PERCENT_UNIT_RE.test(u)) return true;
  if (u.startsWith("percent") || u.startsWith("pct")) return true;
  return false;
}

function isBasisPoints(unit: string | undefined | null): boolean {
  const u = (unit || "").trim().toLowerCase();
  return u === "basis_points" || u === "bps" || u === "bp";
}

/**
 * Convert a parsed parameter into a signed, typed delta for storage.
 *  - direction "decrease"/"reduce"/... flips the sign (direction wins over LLM sign)
 *  - "set" always means an absolute SET of the leaf
 *  - percent-like units (%, pct, bps, …) are relative changes
 *  - currency/absolute increases & decreases are additive (base + delta), not SET
 *  - ambiguous unit on increase/decrease defaults to percent (schema default)
 */
export function toTypedDelta(p: ParsedParameter): { value: number; delta_type: DeltaType } {
  const magnitude = p.magnitude != null && !isNaN(Number(p.magnitude)) ? Number(p.magnitude) : 0;
  const direction = (p.direction || "").toLowerCase();
  const unit = (p.unit || "").trim();

  if (direction === "set") {
    return { value: magnitude, delta_type: "absolute" };
  }

  const absMag = Math.abs(magnitude);
  let signed: number;
  if (DECREASE_DIRECTION_RE.test(direction)) signed = -absMag;
  else if (INCREASE_DIRECTION_RE.test(direction)) signed = absMag;
  else if (magnitude < 0) signed = -absMag;
  else signed = magnitude;

  if (isPercentUnit(unit) || (!unit && (DECREASE_DIRECTION_RE.test(direction) || INCREASE_DIRECTION_RE.test(direction)))) {
    const value = isBasisPoints(unit) ? signed / 100 : signed;
    return { value, delta_type: "percent" };
  }

  if (ABSOLUTE_UNIT_RE.test(unit) && (DECREASE_DIRECTION_RE.test(direction) || INCREASE_DIRECTION_RE.test(direction))) {
    return { value: signed, delta_type: "additive" };
  }

  // Bare absolute / currency without increase/decrease → SET target
  if (ABSOLUTE_UNIT_RE.test(unit)) {
    return { value: magnitude, delta_type: "absolute" };
  }

  // Fallback: treat as percent for relative language, else absolute SET
  if (DECREASE_DIRECTION_RE.test(direction) || INCREASE_DIRECTION_RE.test(direction)) {
    return { value: signed, delta_type: "percent" };
  }
  return { value: magnitude, delta_type: "absolute" };
}

export interface ParseResult {
  parameters: ParsedParameter[];
  clarification_needed?: string;
  follow_up_questions?: FollowUpQuestion[];
  reflection?: {
    thinking: string;
    intent: string;
    assumptions: string[];
    second_order_effects: string[];
    duration_ms: number;
  };
  search_context?: {
    query: string;
    summary: string;
    data_points: string[];
    sources: string[];
  };
  notices?: { type: "warning" | "info"; message: string }[];
  /** Agentic reasoning trace (tool steps). */
  agent_trace?: AgentTraceStep[];
  /** Causal chain from the reasoning agent. */
  causal_chain?: Array<{
    step: string;
    detail?: string;
    kind?: "decomposition" | "research" | "levers" | "preview" | "other";
  }>;
  citations?: Array<{ source: string; snippet?: string; url?: string }>;
  agent_confidence?: number;
  /** Optional in-loop what-if P&L from the reasoning agent (not persisted as a run). */
  preview_pl?: Record<string, number>;
  preview_reconciliation?: {
    reconciled: boolean;
    max_abs_diff: number;
    diffs?: Record<string, { preview: number; final: number; abs_diff: number }>;
    message?: string;
  };
  constraint_violations?: Array<{ lever: string; reason: string }>;
  agent_readiness?: {
    enabled: boolean;
    model_validated: boolean;
    ready: boolean;
    reasons: string[];
  };
}

// ── LLM-powered parsing ──

function buildSystemPrompt(modelDescription: string, contextDescription?: string | null): string {
  let prompt = `You are a financial scenario parser for an FP&A scenario modeling tool.

TASK: Extract ALL scenario parameters from natural language input. You must understand business intent, not just keywords.

${modelDescription}`;

  if (contextDescription) {
    prompt += `\n\n${contextDescription}`;
  }

  prompt += `

RULES:
1. Return ONLY valid JSON with this structure:
{
  "parameters": [...],
  "clarification_needed": "..." or null,
  "follow_up_questions": [...] or null
}
2. Each parameter has: name, variable_type, direction, magnitude, unit, scope (object), confidence (0-1), suggested_variable_id
3. CRITICAL — For "suggested_variable_id": ONLY map to INPUT variables from the model (those tagged [input, percent_delta]). NEVER create parameters for CALCULATED/OUTPUT variables (those tagged [output]). Calculated variables like gross_profit, ebitda, ebit, net_income, profit_before_tax, margins, etc. are automatically recomputed from their formulas — they must NOT be overridden.
4. When the user says "costs go up by 10%", map this to the specific INPUT cost variables (like employee_benefits_delivery, subcontracting_costs, etc.), NOT to calculated totals like cost_of_revenue or gross_profit.
5. variable_type: timeline_shift, cost_change, revenue_change, volume_change, price_change, margin_change, operational_change, or any descriptive type.
6. direction: increase, decrease, delay, accelerate, set, etc.
7. unit: percent, quarter, month, currency, units, basis_points, etc.
8. scope: contextual qualifiers like {"geography": "APAC"}, {"product": "enterprise"}, {"category": "raw_materials"}, etc.
9. confidence: 0-1. Set < 0.8 if the intent is ambiguous.
10. If a single statement implies MULTIPLE changes, extract EACH as a separate parameter but ONLY for INPUT variables.

FOLLOW-UP QUESTIONS:
10. When the input is ambiguous OR you can extract initial parameters but need more detail to be precise, generate "follow_up_questions". Each question has:
    - "id": short key (e.g. "severity", "geography", "timeline", "response_type")
    - "question": the question text
    - "options": array of {"label": display text, "value": a concise value string}
    - "allow_custom": true/false (whether user can type custom answer)
    - "question_type": "choice" (default) or "open" (free-form comment when you cannot recommend)
    - "recommendation" (OPTIONAL): { "value", "label?", "rationale", "confidence" (0-1), "evidence": [{"kind":"model"|"document"|"context"|"web","source","snippet?"}] }
11. For EACH follow-up question, first check whether the MODEL SCHEMA / DRIVER DEPENDENCIES or COMPANY CONTEXT above imply a most-likely answer. If so, include a recommendation where value matches one of your options and each evidence item cites its source. Recommend ONLY what the evidence supports — never invent quotes or model relationships. If dependencies are unclear, do NOT guess: either ask a probing question about the dependency itself, or set question_type to "open" with no recommendation.
12. ALWAYS generate follow_up_questions when:
    - The scenario mentions a competitor action but not the expected impact magnitude
    - The scenario is qualitative and you're guessing at numbers
    - Multiple interpretations exist
    - Geography/product/timeline is unspecified for a scenario that would benefit from it
13. Extract your BEST-GUESS parameters AND ask clarifying questions simultaneously.
14. ALWAYS try to extract at least one parameter. Only return empty parameters if the input truly has no scenario content.
15. Understand common business language and map to the ACTUAL model variables provided above.`;

  return prompt;
}

async function loadActiveModelRaw(
  workspaceId: string,
): Promise<ModelDefinition | DimensionalModelDefinition | null> {
  const r = await pool.query(
    `SELECT model_definition FROM user_models
     WHERE workspace_id = $1 AND is_active = true
     ORDER BY created_at DESC LIMIT 1`,
    [workspaceId],
  );
  if (r.rows.length === 0) return null;
  return r.rows[0].model_definition as ModelDefinition | DimensionalModelDefinition;
}

function sanitizeMemberScope(
  scope: Record<string, string> | undefined,
  dimModel: DimensionalModelDefinition,
): Record<string, string> | undefined {
  if (!scope || Object.keys(scope).length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const [dimId, memberId] of Object.entries(scope)) {
    const dim = dimModel.dimensions.find((d) => d.id === dimId);
    if (!dim) continue;
    if (dim.members.some((m) => m.id === memberId)) {
      out[dimId] = memberId;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function llmParse(
  nlInput: string,
  scope: Scope | undefined,
  searchContext?: SearchResult | null,
  reflectionResult?: ReflectionResult | null,
  scenarioId?: string,
): Promise<ParseResult> {
  if (!getApiKey()) throw new Error("No API key");
  if (!scope) throw new Error("No user — authentication required");

  const rawModel = await loadActiveModelRaw(scope.workspaceId);
  if (!rawModel) throw new Error("No model — onboarding needed");

  const isDim = isDimensionalModelDefinition(rawModel);
  const model = isDim ? null : (rawModel as ModelDefinition);
  const modelDesc = isDim
    ? describeDimensionalModelForLLM(rawModel)
    : describeModelForLLM(rawModel as ModelDefinition);
  const contextDesc = await describeContextForLLM(scope);

  let scenarioContextDesc: string | null = null;
  if (scenarioId) {
    await hydrateScenarioContext(scenarioId);
    scenarioContextDesc = describeScenarioContextForLLM(getScenarioContext(scenarioId));
  }

  let systemPrompt = buildSystemPrompt(modelDesc, contextDesc);
  if (scenarioContextDesc) {
    systemPrompt += `\n\nACTIVE SCENARIO CONTEXT (additive — do not re-extract locked/touched levers unless the user changes them):\n${scenarioContextDesc}`;
  }
  if (isDim) {
    systemPrompt += `\n\nDIMENSIONAL SCOPE: When the user mentions a geography, product, account, or time member (e.g. "EMEA revenue +10%"), set member_scope to {dimension_id: member_id} using ONLY ids from the catalog above. Map the variable to the measure/input id. Unknown members must be omitted.`;
  }

  let userContent = `Scenario input: "${nlInput}"`;

  if (reflectionResult?.thinking) {
    userContent += `\n\n--- PRE-ANALYSIS REASONING ---\n${reflectionResult.thinking}`;
    if (reflectionResult.summary.affected_areas.length > 0) {
      userContent += `\nAffected areas: ${reflectionResult.summary.affected_areas.join(", ")}`;
    }
    if (reflectionResult.summary.suggested_variables.length > 0) {
      userContent += `\nSuggested variables: ${reflectionResult.summary.suggested_variables.join(", ")}`;
    }
    if (reflectionResult.summary.assumptions.length > 0) {
      userContent += `\nAssumptions: ${reflectionResult.summary.assumptions.join("; ")}`;
    }
    userContent += `\n--- END PRE-ANALYSIS ---\n\nIMPORTANT: Use the pre-analysis reasoning above to guide your parameter extraction. Be precise.`;
  }

  if (searchContext?.summary) {
    userContent += `\n\n--- REAL-TIME RESEARCH DATA (from web search) ---\n${searchContext.summary}`;
    if (searchContext.data_points.length > 0) {
      userContent += `\n\nKey quantitative data points:\n${searchContext.data_points.map((d) => `• ${d}`).join("\n")}`;
    }
    userContent += `\n--- END RESEARCH DATA ---\n
IMPORTANT: Use the research data above to derive SPECIFIC, QUANTITATIVE parameters.
Do NOT use generic estimates — use the actual numbers from the research.`;
  }
  userContent += "\n\nExtract ALL parameters. For each, suggest which model variable it maps to (suggested_variable_id).";

  const raw = await callClaudeStructured({
    system: systemPrompt,
    userMessage: userContent,
    schema: llmParseResponseSchema,
    toolName: "submit_scenario_parameters",
    toolDescription: "Submit the extracted scenario parameters and any follow-up questions",
    maxTokens: 4000,
    temperature: 0.2,
    purpose: "parse",
  });

  const parsed: ParseResult = {
    parameters: Array.isArray(raw.parameters) ? raw.parameters : [],
    clarification_needed: raw.clarification_needed ?? undefined,
    follow_up_questions: (() => {
      const qs = normalizeFollowUpQuestions(raw.follow_up_questions ?? []);
      return qs.length > 0 ? qs : undefined;
    })(),
  };

  if (searchContext) {
    parsed.search_context = {
      query: searchContext.query,
      summary: searchContext.summary,
      data_points: searchContext.data_points,
      sources: searchContext.sources,
    };
  }

  if (isDim) {
    for (const p of parsed.parameters) {
      p.member_scope = sanitizeMemberScope(p.member_scope, rawModel);
    }
  }

  // Filter out parameters targeting calculated/output variables — only input vars should be overridden
  if (parsed.parameters.length > 0) {
    const outputVarIds = new Set(
      (isDim ? rawModel.variables : model!.variables)
        .filter((v) => v.tags?.includes("output"))
        .map((v) => v.id),
    );
    const before = parsed.parameters.length;
    parsed.parameters = parsed.parameters.filter((p) => {
      if (p.suggested_variable_id && outputVarIds.has(p.suggested_variable_id)) {
        logger.info(`[Parser] Filtered out parameter for calculated variable: ${p.suggested_variable_id}`);
        return false;
      }
      return true;
    });
    if (before > parsed.parameters.length) {
      logger.info(`[Parser] Removed ${before - parsed.parameters.length} parameters targeting calculated variables`);
    }
  }

  if (parsed.parameters.length === 0 && !parsed.follow_up_questions?.length && !parsed.clarification_needed) {
    parsed.clarification_needed =
      "I couldn't extract clear parameters. Could you be more specific? For example: 'raw materials increase 8%' or 'delay APAC launch by one quarter'.";
  }

  // Guarantee structured probing questions for ambiguous prompts
  const dependencyDesc = model
    ? describeDriverDependencies(model)
    : isDim
      ? describeDriverDependencies(rawModel)
      : undefined;
  parsed.follow_up_questions = await ensureProbingQuestions(nlInput, parsed, {
    scope,
    modelDesc,
    dependencyDesc,
    contextDesc,
  });

  return parsed;
}

const probingQuestionsSchema = z.object({
  questions: z.array(followUpQuestionSchema).min(1).max(5),
});

export type ProbingGrounding = {
  scope?: Scope;
  modelDesc?: string;
  dependencyDesc?: string;
  contextDesc?: string | null;
};

const PROBING_SYSTEM_PROMPT = `Ask concise FP&A probing questions to turn an ambiguous scenario into
measurable lever changes. Return 1–3 questions with optional multiple-choice options.
Focus on magnitude, which P&L drivers, geography/segment scope, and timing.

For EACH question, first check whether the MODEL DRIVERS, COMPANY CONTEXT, or DOCUMENT EVIDENCE
below imply a most-likely answer. If so, include recommendation: {value, rationale, confidence, evidence[]}
where value matches one of your options and each evidence item cites its source (kind: model|document|context|web).
Recommend ONLY what the evidence supports — never invent quotes or model relationships.
If the dependencies are unclear from the model and documents, do NOT guess: either ask a probing
question about the dependency itself, or set question_type to "open" with no recommendation so the
user can answer freely.`;

function looksAmbiguous(nlInput: string, parsed: ParseResult): boolean {
  if (isExplicitLeverChange(nlInput)) return false;
  if (isOpenEndedQuestion(nlInput)) return true;
  if (parsed.parameters.length === 0) return true;
  if (parsed.parameters.every((p) => p.confidence < 0.75)) return true;
  // Qualitative language without a clear magnitude
  if (
    /\b(tougher|softer|weaker|stronger|pressure|headwind|tailwind|uncertain|maybe|somewhat)\b/i.test(
      nlInput,
    ) &&
    !/\b\d+(?:\.\d+)?\s*%/.test(nlInput)
  ) {
    return true;
  }
  return false;
}

function synthesizeFallbackQuestion(nlInput: string): FollowUpQuestion {
  return {
    id: `q_clarify_${Math.random().toString(36).slice(2, 8)}`,
    question:
      "Which drivers should we stress for this scenario (e.g. volume, price, raw materials, OpEx), and by roughly how much?",
    options: [
      { label: "Volume down 5%", value: "volume_down_5" },
      { label: "Price down 3%", value: "price_down_3" },
      { label: "Raw materials up 8%", value: "materials_up_8" },
      { label: "OpEx up 5%", value: "opex_up_5" },
    ],
    allow_custom: true,
    question_type: "choice",
  };
}

/**
 * Analysis-tier clarifying questions when the prompt is ambiguous and the
 * Haiku parse returned none. Guarantees ≥1 structured question.
 */
async function ensureProbingQuestions(
  nlInput: string,
  parsed: ParseResult,
  grounding?: ProbingGrounding,
): Promise<FollowUpQuestion[] | undefined> {
  if (parsed.follow_up_questions && parsed.follow_up_questions.length > 0) {
    const normalized = normalizeFollowUpQuestions(parsed.follow_up_questions);
    return normalized.length > 0 ? normalized : undefined;
  }
  if (!looksAmbiguous(nlInput, parsed)) {
    return parsed.follow_up_questions;
  }

  if (getApiKey()) {
    try {
      let documentEvidence = "";
      if (grounding?.scope?.workspaceId) {
        try {
          const chunks = await searchDocumentChunksInDb(nlInput, grounding.scope.workspaceId, 5);
          if (chunks.length > 0) {
            documentEvidence = chunks
              .map((c) => `• [${c.document_name}] ${c.text.slice(0, 500)}`)
              .join("\n");
          }
        } catch (e) {
          logger.warn(`[Parser] Document RAG for probing failed: ${(e as Error).message}`);
        }
      }

      const userParts: Record<string, unknown> = {
        prompt: nlInput,
        extracted_parameters: parsed.parameters,
        clarification_needed: parsed.clarification_needed,
      };
      if (grounding?.dependencyDesc) userParts.MODEL_DRIVERS = grounding.dependencyDesc;
      else if (grounding?.modelDesc) userParts.MODEL_SCHEMA = grounding.modelDesc;
      if (grounding?.contextDesc) userParts.COMPANY_CONTEXT = grounding.contextDesc;
      if (documentEvidence) userParts.DOCUMENT_EVIDENCE = documentEvidence;

      const raw = await callClaudeStructured({
        purpose: "business_analysis",
        toolName: "submit_probing_questions",
        toolDescription: "Submit clarifying questions for an ambiguous scenario prompt",
        schema: probingQuestionsSchema,
        maxTokens: 2000,
        temperature: 0.3,
        system: PROBING_SYSTEM_PROMPT,
        userMessage: JSON.stringify(userParts),
      });
      if (raw.questions?.length) {
        const normalized = normalizeFollowUpQuestions(raw.questions);
        if (normalized.length > 0) return normalized;
      }
    } catch (e) {
      logger.warn(`[Parser] Probing-question generation failed: ${(e as Error).message}`);
    }
  }

  return [synthesizeFallbackQuestion(nlInput)];
}

// ── Minimal heuristic fallback (no hardcoded business scenarios) ──

const PCT_PATTERNS = [
  /(\w+(?:\s+\w+)*?)\s+(?:increase|rise|grow|go\s*up)s?\s+(?:by\s+)?(\d+(?:\.\d+)?)\s*%/gi,
  /(\w+(?:\s+\w+)*?)\s+(?:decrease|decline|drop|fall|go\s*down|cut|reduce)s?\s+(?:by\s+)?(\d+(?:\.\d+)?)\s*%/gi,
  /(\d+(?:\.\d+)?)\s*%\s+(?:increase|rise|growth)\s+(?:in\s+)?(\w+(?:\s+\w+)*)/gi,
  /(\d+(?:\.\d+)?)\s*%\s+(?:decrease|decline|drop|reduction|cut)\s+(?:in\s+)?(\w+(?:\s+\w+)*)/gi,
  /(?:increase|raise|boost|grow)\s+(\w+(?:\s+\w+)*?)\s+(?:by\s+)?(\d+(?:\.\d+)?)\s*%/gi,
  /(?:decrease|reduce|cut|lower)\s+(\w+(?:\s+\w+)*?)\s+(?:by\s+)?(\d+(?:\.\d+)?)\s*%/gi,
];

/**
 * Dynamically map a term to a model variable using the user's model.
 */
function dynamicGuessVariable(term: string, model: ModelDefinition | null): string | undefined {
  if (!model) return undefined;
  const lower = term.toLowerCase().trim();
  for (const v of model.variables) {
    if (v.id === lower) return v.id;
    if (v.name.toLowerCase() === lower) return v.id;
    if (lower.includes(v.id) || v.id.includes(lower)) return v.id;
    if (lower.includes(v.name.toLowerCase()) || v.name.toLowerCase().includes(lower)) return v.id;
  }
  return undefined;
}

function heuristicParse(nlInput: string, model: ModelDefinition | null): ParseResult {
  const parameters: ParsedParameter[] = [];

  // Only extract explicit numeric percentage patterns — no guessing
  for (const regex of PCT_PATTERNS) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(nlInput)) !== null) {
      const isFirstNum = /^\d/.test(match[1]);
      const subject = isFirstNum ? match[2] : match[1];
      const magnitude = parseFloat(isFirstNum ? match[1] : match[2]);
      const isIncrease = /increase|rise|growth|raise|boost|grow|go\s*up/i.test(match[0]);
      const direction = isIncrease ? "increase" : "decrease";
      const suggestedId = dynamicGuessVariable(subject.trim(), model);

      if (suggestedId && parameters.some((p) => p.suggested_variable_id === suggestedId)) continue;

      parameters.push({
        name: `${subject.trim()} ${direction} ${magnitude}%`,
        variable_type: isIncrease ? "cost_increase" : "cost_decrease",
        direction,
        magnitude,
        unit: "percent",
        scope: { category: subject.trim().toLowerCase() },
        confidence: suggestedId ? 0.85 : 0.6,
        suggested_variable_id: suggestedId,
      });
    }
  }

  if (parameters.length === 0) {
    return {
      parameters: [],
      clarification_needed: model
        ? "I'd like to model this scenario but need more specifics. Try describing what changes, by how much, and in what area. For example:\n" +
          `- "${model.variables[0]?.name || "Revenue"} increase 10%"\n` +
          `- "${model.variables.find(v => v.tags?.includes("input"))?.name || "Costs"} decrease 5%"\n` +
          "- Or describe a business scenario for AI-powered analysis (requires API key)"
        : "No model has been created yet. Please upload your financial documents and build context first.",
    };
  }

  return { parameters };
}

// ── Main entry point ──

export async function parseScenario(
  nlInput: string,
  scope?: Scope,
  scenarioId?: string,
): Promise<ParseResult> {
  const apiKey = getApiKey();
  const trimmed = nlInput.trim();
  const notices: { type: "warning" | "info"; message: string }[] = [];

  // Load the workspace's model for context (skip when no authenticated scope)
  let userModel: ModelDefinition | null = null;
  if (scope) {
    try {
      userModel = await getWorkspaceModelDefinition(scope.workspaceId);
    } catch {
      // If model lookup fails, continue — heuristic will guide user
    }
  }

  if (!userModel) {
    notices.push({
      type: "info",
      message: "No financial model found. Please upload documents and build your company context to enable scenario modeling.",
    });
  }

  // Agentic path for open-ended questions (when enabled); keep fast path for explicit % levers
  const agentProfileOn =
    config.DEPLOYMENT_PROFILE === "showcase" || config.DEPLOYMENT_PROFILE === "enterprise";
  const useAgent =
    !!scope &&
    !!apiKey &&
    (!!config.SHOWCASE_AGENT_ENABLED || agentProfileOn) &&
    isOpenEndedQuestion(trimmed) &&
    !isExplicitLeverChange(trimmed);

  if (useAgent) {
    logger.info("[Parser] Routing to agentic scenario reasoning...");
    const agentResult = await runScenarioReasoning(trimmed, scope!, scenarioId);
    const result: ParseResult = {
      parameters: agentResult.parameters,
      clarification_needed: agentResult.clarification_needed,
      follow_up_questions: agentResult.follow_up_questions,
      agent_trace: agentResult.agent_trace,
      causal_chain: agentResult.causal_chain,
      citations: agentResult.citations,
      agent_confidence: agentResult.confidence,
      preview_pl: agentResult.final_preview_pl ?? agentResult.preview_pl,
      preview_reconciliation: agentResult.preview_reconciliation,
      constraint_violations: agentResult.constraint_violations,
      agent_readiness: agentResult.readiness
        ? {
            enabled: agentResult.readiness.enabled,
            model_validated: agentResult.readiness.model_validated,
            ready: agentResult.readiness.ready,
            reasons: agentResult.readiness.reasons,
          }
        : undefined,
    };
    if (agentResult.error) {
      notices.push({ type: "warning", message: agentResult.error });
    }
    if (notices.length > 0) result.notices = notices;

    let agentGrounding: ProbingGrounding | undefined;
    if (scope) {
      try {
        const ctxDesc = await describeContextForLLM(scope);
        agentGrounding = {
          scope,
          modelDesc: userModel ? describeModelForLLM(userModel) : undefined,
          dependencyDesc: userModel ? describeDriverDependencies(userModel) : undefined,
          contextDesc: ctxDesc,
        };
      } catch {
        agentGrounding = { scope };
      }
    }
    result.follow_up_questions = await ensureProbingQuestions(trimmed, result, agentGrounding);

    // If agent produced parameters (or a clear clarification), return; else fall through
    if (result.parameters.length > 0 || result.clarification_needed || result.follow_up_questions?.length) {
      return result;
    }
    notices.push({
      type: "info",
      message: "Agentic analysis did not yield parameters — falling back to standard parser.",
    });
  }

  const searchNeeded = needsExternalSearch(trimmed);

  // Step 1: Check if input needs real-time macro/news research
  let searchContext: SearchResult | null = null;
  if (searchNeeded) {
    const perplexityKey = process.env.PERPLEXITY_API_KEY;
    if (!perplexityKey) {
      logger.warn("[Parser] Perplexity key missing — search skipped");
      notices.push({
        type: "warning",
        message: "Real-time news/macro search is unavailable — PERPLEXITY_API_KEY is not configured. The system will use its built-in knowledge instead.",
      });
    } else {
      try {
        logger.info("[Parser] External research needed — calling Perplexity...");
        searchContext = await searchPerplexity(trimmed);
        if (searchContext) {
          logger.info(`[Parser] Perplexity returned ${searchContext.data_points.length} data points`);
        }
      } catch (e) {
        logger.warn({ detail: (e as Error).message }, "[Parser] Perplexity search failed:");
        notices.push({
          type: "warning",
          message: "Real-time search failed — proceeding with built-in knowledge.",
        });
      }
    }
  }

  // Step 2: Reflection / thinking loop
  let reflectionResult: ReflectionResult | null = null;
  let llmAvailable = false;
  if (apiKey && trimmed.length >= 5) {
    try {
      logger.info("[Parser] Running reflection loop...");
      reflectionResult = await reflect(trimmed, searchContext, scope);
      if (reflectionResult) {
        llmAvailable = true;
        logger.info(`[Parser] Reflection complete (${reflectionResult.duration_ms}ms)`);
      }
    } catch (e) {
      const errMsg = (e as Error).message;
      logger.warn({ detail: errMsg }, "[Parser] Reflection failed:");
      if (errMsg.includes("401") || errMsg.includes("invalid") || errMsg.includes("API key") || errMsg.includes("authentication")) {
        notices.push({
          type: "warning",
          message: "AI-powered analysis is unavailable — the Anthropic API key appears to be invalid. The system will use rule-based parsing instead.",
        });
      }
    }
  } else if (!apiKey) {
    notices.push({
      type: "warning",
      message: "AI-powered analysis is unavailable — ANTHROPIC_API_KEY is not configured. The system will use rule-based parsing.",
    });
  }

  // Step 3: LLM parse (enriched with reflection + search context + scenario context)
  if (apiKey && trimmed.length >= 5) {
    try {
      const result = await llmParse(trimmed, scope, searchContext, reflectionResult, scenarioId);
      llmAvailable = true;

      if (reflectionResult) {
        result.reflection = {
          thinking: reflectionResult.thinking,
          intent: reflectionResult.summary.intent,
          assumptions: reflectionResult.summary.assumptions,
          second_order_effects: reflectionResult.summary.second_order_effects,
          duration_ms: reflectionResult.duration_ms,
        };
      }

      if (notices.length > 0) result.notices = notices;

      if (result.parameters.length > 0 || result.clarification_needed || result.follow_up_questions?.length) {
        return result;
      }
    } catch (e) {
      const errMsg = (e as Error).message;
      logger.warn({ detail: errMsg }, "[Parser] LLM parse failed, falling back to heuristic:");
      if ((errMsg.includes("401") || errMsg.includes("invalid") || errMsg.includes("API key") || errMsg.includes("authentication")) && !notices.some((n) => n.message.includes("Anthropic API key"))) {
        notices.push({
          type: "warning",
          message: "AI-powered analysis is unavailable — the Anthropic API key appears to be invalid.",
        });
      }
    }
  }

  // Step 4: Fallback — minimal heuristic extraction (explicit numerics only)
  const heuristic = heuristicParse(trimmed, userModel);

  if (searchContext) {
    heuristic.search_context = {
      query: searchContext.query,
      summary: searchContext.summary,
      data_points: searchContext.data_points,
      sources: searchContext.sources,
    };
  }
  if (reflectionResult) {
    heuristic.reflection = {
      thinking: reflectionResult.thinking,
      intent: reflectionResult.summary.intent,
      assumptions: reflectionResult.summary.assumptions,
      second_order_effects: reflectionResult.summary.second_order_effects,
      duration_ms: reflectionResult.duration_ms,
    };
  }

  if (!llmAvailable && heuristic.parameters.length === 0 && searchNeeded) {
    heuristic.clarification_needed =
      "This looks like a macroeconomic or news-driven scenario that works best with AI-powered analysis.\n\n" +
      "**To get the best results:**\n" +
      "1. Add specific numbers based on your model variables\n" +
      "2. Configure API keys for full AI + real-time search capabilities\n\n" +
      "**The rule-based parser works with explicit inputs like:**\n" +
      `- "${userModel?.variables[0]?.name || "Revenue"} increase 10%"\n` +
      `- "${userModel?.variables.find(v => v.tags?.includes("input"))?.name || "Costs"} decrease 5%"`;
  }

  if (notices.length > 0) heuristic.notices = notices;
  let heuristicGrounding: ProbingGrounding | undefined;
  if (scope) {
    try {
      const ctxDesc = await describeContextForLLM(scope);
      heuristicGrounding = {
        scope,
        modelDesc: userModel ? describeModelForLLM(userModel) : undefined,
        dependencyDesc: userModel ? describeDriverDependencies(userModel) : undefined,
        contextDesc: ctxDesc,
      };
    } catch {
      heuristicGrounding = { scope };
    }
  }
  heuristic.follow_up_questions = await ensureProbingQuestions(trimmed, heuristic, heuristicGrounding);
  return heuristic;
}
