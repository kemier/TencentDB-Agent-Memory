/**
 * skill.extract 的 Langfuse 根 span。
 *
 * 主 review 的 ai.generateText 在 runner 返回前就结束，事后改不了它的 output。
 * 这里包一层仍打开的父 span，等工具写完并回读落库内容后再写
 * langfuse.observation.output，trace 根上就能直接看到抽取出的 skill。
 */

import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import type { SkillCore } from "./skill-core.js";
import type { ExtractedSkillCandidate } from "./skill-tools.js";

export const SKILL_EXTRACT_SPAN_NAME = "skill.extract";

const TRACER_NAME = "memory-core-skill";

export interface SkillExtractTraceInput {
  sessionId?: string;
  userId?: string;
  teamId: string;
  agentId: string;
  taskId?: string;
  reason?: string;
  transcript: string;
  existingSkills?: string;
}

export interface ExtractedSkillListing {
  action: ExtractedSkillCandidate["action"];
  name: string;
  skill_id: string;
  version: number;
  description: string;
  content: string;
  file_path?: string;
  file_content?: string;
  file_encoding?: "utf-8" | "base64";
}

export async function withSkillExtractSpan<T>(
  input: SkillExtractTraceInput,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer(TRACER_NAME);
  return tracer.startActiveSpan(SKILL_EXTRACT_SPAN_NAME, async (span) => {
    span.setAttribute("langfuse.observation.type", "agent");
    span.setAttribute("langfuse.trace.name", SKILL_EXTRACT_SPAN_NAME);
    span.setAttribute("gen_ai.operation.name", "invoke_agent");
    span.setAttribute("gen_ai.agent.name", "skill-review");
    span.setAttribute("langfuse.trace.tags", [
      "skill-extract",
      `team:${input.teamId}`,
      `agent:${input.agentId}`,
    ]);
    if (input.sessionId) {
      span.setAttribute("langfuse.session.id", input.sessionId);
      span.setAttribute("gen_ai.conversation.id", input.sessionId);
    }
    if (input.userId) span.setAttribute("langfuse.user.id", input.userId);
    if (input.taskId) {
      span.setAttribute("langfuse.observation.metadata.task_id", input.taskId);
    }
    span.setAttribute("langfuse.observation.input", JSON.stringify({
      reason: input.reason,
      transcript: input.transcript,
      existing_skills: input.existingSkills,
    }));
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message });
      if (err instanceof Error) span.recordException(err);
      throw err;
    } finally {
      span.end();
    }
  });
}

export async function recordExtractedSkills(
  span: Span,
  opts: {
    core: SkillCore;
    teamId: string;
    candidates: ExtractedSkillCandidate[];
    summary: string;
  },
): Promise<ExtractedSkillListing[]> {
  const skills: ExtractedSkillListing[] = [];
  for (const candidate of opts.candidates) {
    skills.push(await readExtractedSkill(opts.core, opts.teamId, candidate));
  }
  span.setAttribute("langfuse.observation.output", JSON.stringify({
    summary: opts.summary,
    skills,
  }));
  return skills;
}

async function readExtractedSkill(
  core: SkillCore,
  teamId: string,
  candidate: ExtractedSkillCandidate,
): Promise<ExtractedSkillListing> {
  if (!candidate.skill_id) {
    throw new Error(`skill.extract candidate ${candidate.name} is missing skill_id`);
  }
  if (typeof candidate.version !== "number") {
    throw new Error(`skill.extract candidate ${candidate.skill_id} is missing version`);
  }
  const skill = await core.get({
    team_id: teamId,
    skill_id: candidate.skill_id,
    version: candidate.version,
  });
  const listing: ExtractedSkillListing = {
    action: candidate.action,
    name: skill.name,
    skill_id: skill.skill_id,
    version: skill.version,
    description: skill.description,
    content: skill.content,
  };
  if (candidate.action !== "files_write") return listing;
  if (!candidate.file_path) {
    throw new Error(`skill.extract files_write ${candidate.skill_id} is missing file_path`);
  }
  const file = await core.readFile({
    team_id: teamId,
    skill_id: candidate.skill_id,
    version: candidate.version,
    path: candidate.file_path,
  });
  listing.file_path = file.path;
  listing.file_content = file.content;
  listing.file_encoding = file.encoding;
  return listing;
}
