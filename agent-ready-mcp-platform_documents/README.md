# Agent-Ready MCP Platform — design package

Architecture blueprint and diagrams for a platform that turns existing apps into permission-checked MCP tools. Design only; no code yet.

| Path | What it is |
|---|---|
| `CLAUDE.md` | Start here (also read automatically by Claude Code): summary, rules, terms, open items |
| `docs/01_Blueprint.md` | Full architecture blueprint |
| `docs/02_Diagram_Walkthrough.md` | Every box and arrow of the big diagram, in sequence |
| `docs/03_Tech_Stack.md` | Technologies, frameworks and tools, in build order |
| `docs/04_Tool_Runtime_Guide.md` | How the MCP side and the tool runtime work |
| `diagrams/Full_Architecture_Diagram.pdf` | Big diagram, vector, zoomable |
| `diagrams/Full_Architecture_Diagram.png` | Big diagram, preview image |
| `diagrams/Full_Architecture_Diagram.drawio` | Big diagram, editable in draw.io |
| `diagrams/Full_Architecture_Diagram.mmd` | Big diagram as Mermaid code |
| `diagrams/Unified_Architecture.svg` / `.png` | One-page version with plain-word arrows |
| `docs/05_Slice_Map.md` | Build order as vertical slices (proposal): groundwork, slice 1 and its blocking questions |

Put this folder at the root of your project in VS Code so Claude Code picks up `CLAUDE.md`.

Phase 2 (planned): support for legacy systems with no HTTP API is recorded in `docs/01_Blueprint.md` section 16, with candidate tools in `docs/03_Tech_Stack.md` section 18 and runtime impact in `docs/04_Tool_Runtime_Guide.md` section 9.
