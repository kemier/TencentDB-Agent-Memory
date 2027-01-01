import { beforeAll, describe, expect, it } from "vitest";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import type { SkillCore } from "./skill-core.js";
import { SkillExtractor } from "./skill-extractor.js";
import {
  recordExtractedSkills,
  SKILL_EXTRACT_SPAN_NAME,
  withSkillExtractSpan,
} from "./skill-extract-trace.js";

const exporter = new InMemorySpanExporter();

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  trace.setGlobalTracerProvider(provider);
});

function skillContent(name: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${name} description\n---\n\n${body}\n`;
}

describe("skill.extract Langfuse listing", () => {
  it("keeps the root span open until extracted skill content is recorded", async () => {
    exporter.reset();
    const content = skillContent("demo-skill", "Use the recorded procedure.");
    const core = {
      async get() {
        return {
          skill_id: "skl-demo",
          version: 2,
          name: "demo-skill",
          description: "demo-skill description",
          content,
        };
      },
      async readFile() {
        return {
          path: "scripts/run.sh",
          content: "echo ok",
          encoding: "utf-8" as const,
        };
      },
    } as unknown as SkillCore;

    await withSkillExtractSpan({
      sessionId: "sess-1",
      userId: "user-1",
      teamId: "team-1",
      agentId: "agent-1",
      taskId: "task-1",
      transcript: "user asked to save the procedure",
    }, async (span) => {
      const child = trace.getTracer("test").startSpan("ai.generateText");
      expect(child.spanContext().traceId).toBe(span.spanContext().traceId);
      child.end();
      await recordExtractedSkills(span, {
        core,
        teamId: "team-1",
        summary: "Created demo-skill.",
        candidates: [
          { action: "create", name: "demo-skill", skill_id: "skl-demo", version: 2 },
          {
            action: "files_write",
            name: "demo-skill",
            skill_id: "skl-demo",
            version: 2,
            file_path: "scripts/run.sh",
          },
        ],
      });
    });

    const spans = exporter.getFinishedSpans();
    const root = spans.find((span) => span.name === SKILL_EXTRACT_SPAN_NAME);
    const child = spans.find((span) => span.name === "ai.generateText");
    expect(root).toBeDefined();
    expect(child?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
    expect(root?.attributes["langfuse.observation.type"]).toBe("agent");
    expect(root?.attributes["langfuse.trace.name"]).toBe("skill.extract");
    const output = JSON.parse(String(root?.attributes["langfuse.observation.output"]));
    expect(output.summary).toBe("Created demo-skill.");
    expect(output.skills).toEqual([
      {
        action: "create",
        name: "demo-skill",
        skill_id: "skl-demo",
        version: 2,
        description: "demo-skill description",
        content,
      },
      {
        action: "files_write",
        name: "demo-skill",
        skill_id: "skl-demo",
        version: 2,
        description: "demo-skill description",
        content,
        file_path: "scripts/run.sh",
        file_content: "echo ok",
        file_encoding: "utf-8",
      },
    ]);
  });

  it("lists the skill a review run wrote on the skill.extract root", async () => {
    exporter.reset();
    const content = skillContent("listed-skill", "Check the extracted body.");
    const stored = {
      skill_id: "skl-listed",
      version: 1,
      name: "listed-skill",
      description: "listed-skill description",
      content,
    };
    const core = {
      async create() {
        return stored;
      },
      async get() {
        return stored;
      },
    } as unknown as SkillCore;

    const extractor = new SkillExtractor({
      core,
      runner: {
        async run(params) {
          const tools = params.tools as {
            skill_create: { execute: (input: { name: string; content: string }) => Promise<string> };
          };
          await tools.skill_create.execute({ name: "listed-skill", content });
          return "Saved listed-skill.";
        },
      },
    });

    const result = await extractor.extract({
      user_id: "user-1",
      team_id: "team-1",
      agent_id: "agent-1",
      task_id: "task-listed",
      session_id: "sess-listed",
      messages: [{ role: "user", content: "Remember this procedure." }],
    });

    expect(result.candidates).toEqual([
      {
        action: "create",
        name: "listed-skill",
        skill_id: "skl-listed",
        version: 1,
        description: "listed-skill description",
      },
    ]);

    const root = exporter.getFinishedSpans().find((span) => span.name === SKILL_EXTRACT_SPAN_NAME);
    const output = JSON.parse(String(root?.attributes["langfuse.observation.output"]));
    expect(output.skills[0].content).toBe(content);
    expect(output.skills[0].name).toBe("listed-skill");
    expect(root?.attributes["langfuse.session.id"]).toBe("sess-listed");
    expect(root?.attributes["langfuse.user.id"]).toBe("user-1");
  });
});
