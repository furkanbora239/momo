import type { JevQuestionSet } from "@oh-my-opencode/decision-core"

type Row = { model?: { providerID: string; id: string }; outcome?: string }

export function wireRows(questions: JevQuestionSet): [string, Row & { model: NonNullable<Row["model"]> }][] {
  if (questions.candidate?.type !== "choice") return []
  return Object.entries(questions.candidate.criteria).flatMap(([id, raw]) => {
    const row = JSON.parse(raw) as Row
    return row.model ? [[id, { ...row, model: row.model }]] : []
  })
}

export function wireChoice(questions: JevQuestionSet, name: string, choice: string, confidence = 1) {
  const question = questions[name]
  const ids = question?.type === "choice" ? Object.keys(question.criteria) : []
  return { type: "choice" as const, choice, confidence,
    probabilities: Object.fromEntries([...new Set([...ids, choice])].map(id => [id, id === choice ? 1 : 0])) }
}
