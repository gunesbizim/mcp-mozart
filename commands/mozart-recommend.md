---
description: Ask mozart which MCP tools to consult for a query.
argument-hint: "<query>"
---

mozart returns a ranked list of tools across all registered MCP servers, with cosine similarity scores and short reasons. Use the recommendations to pick which tool(s) to actually invoke.

```
/mozart-recommend how does authentication work?
```

mozart does not call the recommended tools — it returns metadata so you can call the right one with the proper typed parameters.
