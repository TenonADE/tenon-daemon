export function stripUserContext(text: string) {
  return text.trim()
    .replace(/^(?:<(environment_context|turn_aborted|subagent_notification|kettu-plan|user_instructions)>[\s\S]*?<\/\1>\s*)+/u, "")
    .replace(/^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/u, "$1");
}
