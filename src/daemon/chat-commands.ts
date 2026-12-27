/** Only a whole, new message in the orchestrator chat can be a command. */
export function chatCommand(text: string) {
  switch (text.trim()) {
    case "/help": return "help";
    case "/version": return "version";
    case "/reload":
    case "/reload-config": return "reload";
    case "/restart": return "restart";
  }
}
