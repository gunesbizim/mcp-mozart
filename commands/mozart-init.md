---
description: Discover MCPs in this project and build the mozart capability index.
---

Run `mozart init` to scan all `.mcp.json` files (project + user-global), connect to each registered MCP server, and embed their tool descriptions for fast cosine-based routing.

If you have `ANTHROPIC_API_KEY` set, you can also pass `--augment` to expand thin tool descriptions for better routing quality.

```bash
mozart init [--config <path>] [--verbose] [--augment]
```
