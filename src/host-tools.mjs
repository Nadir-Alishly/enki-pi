// pi's tool calls in the shape policy.mjs reads (Claude Code's names), so decide() keeps one input shape.
// shortcut: find and ls map to Grep (read-only, path checks only); give them their own rules if they need any.
export function toPolicyCall(toolName, input = {}) {
  switch (toolName) {
    case 'bash':
      return { tool: 'Bash', input: { command: input.command } }
    case 'read':
      return { tool: 'Read', input: { file_path: input.path } }
    case 'write':
      return { tool: 'Write', input: { file_path: input.path, content: input.content } }
    case 'edit':
      return { tool: 'Edit', input: { file_path: input.path, edits: (input.edits ?? []).map(edit => ({ new_string: edit.newText })) } }
    case 'grep':
    case 'find':
    case 'ls':
      return { tool: 'Grep', input: { path: input.path, pattern: input.pattern } }
    default:
      return { tool: toolName, input }
  }
}
