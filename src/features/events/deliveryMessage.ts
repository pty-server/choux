import type { PendingQuestion } from "../../registry/types";

type SubmittedQuestion = Pick<PendingQuestion, "status" | "submitted" | "options">;

function submittedReply({ submitted, options }: SubmittedQuestion): string {
  if (submitted === undefined) return "your answer";
  if ("cancelled" in submitted) return "your cancellation";
  const label = options.find((option) => option.id === submitted.answer)?.label ?? submitted.answer;
  return `your answer "${label}"`;
}

export function deliveryMessage(question: SubmittedQuestion): string {
  if (question.status === "sending") return `Sending ${submittedReply(question)}...`;
  if (question.status === "uncertain") {
    return `It is unknown whether ${submittedReply(question)} was delivered. Choux will not send it again. Dismiss this notice, then check whether the agent is still waiting.`;
  }
  return "";
}
