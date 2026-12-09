# AgentCenter

Local control center for **Claude Code** configurations: inspect everything the agent loads (skills, subagents, slash commands, hooks, MCP servers, rules, memory), see where each item comes from, measure startup token weight and real usage from local transcripts, detect broken/duplicate/risky config, compose linear or branched workflows, and apply AI-assisted edits with diffs and backups.

Zero external npm dependencies — requires only **Node.js 20+**.

## Quick Start (macOS / Linux / Windows)

```bash
cd agentcenter

# Try on a built-in fixture repo full of sample items and issues (port 47822)
npm run dev:fixture

# Run against your real ~/.claude configuration (port 47821)
npm start

# Run the 48 end-to-end checks
npm test
```

See [agentcenter/README.md](./agentcenter/README.md) for full documentation, keyboard shortcuts, environment variables, and architecture.
