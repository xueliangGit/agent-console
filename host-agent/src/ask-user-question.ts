import type { AskUserQuestionItem } from "@agent-console/protocol";

const MAX_QUESTIONS = 20;
const MAX_OPTIONS = 50;
const MAX_TEXT = 2000;

function cleanText(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function isAskUserQuestionTool(tool: string): boolean {
  return String(tool ?? "").trim().toLowerCase() === "askuserquestion";
}

export function normalizeAskUserQuestionInput(input: unknown): AskUserQuestionItem[] | undefined {
  const record = asRecord(input);
  let rawQuestions: unknown[];
  if (Array.isArray(input)) {
    rawQuestions = input;
  } else if (record && Array.isArray(record.questions)) {
    rawQuestions = record.questions;
  } else if (record && typeof record.question === "string") {
    rawQuestions = [record];
  } else {
    return undefined;
  }

  const questions: AskUserQuestionItem[] = [];
  for (const raw of rawQuestions.slice(0, MAX_QUESTIONS)) {
    if (typeof raw === "string") {
      const question = cleanText(raw);
      if (!question) continue;
      questions.push({ question, header: "", options: [], multiSelect: false });
      continue;
    }
    const item = asRecord(raw);
    if (!item) continue;
    const question = cleanText(item.question);
    if (!question) continue;
    const options: AskUserQuestionItem["options"] = [];
    if (Array.isArray(item.options)) {
      for (const rawOption of item.options.slice(0, MAX_OPTIONS)) {
        if (typeof rawOption === "string") {
          const label = cleanText(rawOption, 200);
          if (label) options.push({ label, description: "" });
          continue;
        }
        const option = asRecord(rawOption);
        if (!option) continue;
        const label = cleanText(option.label, 200);
        if (!label) continue;
        const description = cleanText(option.description, 1000);
        const preview = typeof option.preview === "string" ? cleanText(option.preview) : undefined;
        options.push({
          label,
          description,
          ...(preview ? { preview } : {}),
        });
      }
    }
    questions.push({
      question,
      header: cleanText(item.header, 200),
      options,
      multiSelect: item.multiSelect === true,
    });
  }
  return questions.length > 0 ? questions : undefined;
}

export function summarizeAskUserQuestion(questions?: AskUserQuestionItem[]): string {
  if (!questions || questions.length === 0) return "AskUserQuestion（问题内容无法解析）";
  const parts = questions.map((q) => (q.header ? `[${q.header}] ${q.question}` : q.question));
  const text = `问答：${parts.join(" / ")}`;
  return text.length <= 500 ? text : `${text.slice(0, 500)}…`;
}

export function summarizeApprovalInput(tool: string, input: unknown): string {
  if (isAskUserQuestionTool(tool)) {
    const questions = normalizeAskUserQuestionInput(input);
    return summarizeAskUserQuestion(questions);
  }
  const record = asRecord(input) ?? {};
  if (typeof record.command === "string" && record.command.trim()) return record.command;
  if (typeof record.file_path === "string" && record.file_path.trim()) {
    const description =
      typeof record.description === "string" && record.description.trim()
        ? ` — ${record.description.trim()}`
        : "";
    return `${record.file_path.trim()}${description}`;
  }
  if (typeof record.path === "string" && record.path.trim()) return record.path.trim();
  if (typeof record.url === "string" && record.url.trim()) return record.url.trim();
  if (typeof record.pattern === "string" && record.pattern.trim()) {
    return `${tool}: ${record.pattern.trim()}`;
  }
  try {
    return JSON.stringify(input ?? {});
  } catch {
    return tool;
  }
}

export function validateAskUserAnswers(
  questions: AskUserQuestionItem[] | undefined,
  rawAnswers: unknown,
):
  | { ok: true; answers: Record<string, string> }
  | { ok: false; missing: string[] } {
  if (!questions || questions.length === 0) return { ok: false, missing: [] };
  const answersRecord = asRecord(rawAnswers);
  const answers: Record<string, string> = {};
  const missing: string[] = [];
  for (const question of questions) {
    const raw = answersRecord?.[question.question];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) {
      missing.push(question.question);
      continue;
    }
    answers[question.question] = value.slice(0, MAX_TEXT);
  }
  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, answers };
}
