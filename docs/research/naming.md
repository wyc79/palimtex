# PalimTeX Naming Availability & Conflict Analysis

> **Status:** Research checkpoint (pre-registration, pre-publication)  
> **Verification Date:** 2026-11-29  
> **Scope:** Working name **PalimTeX** and proposed package/repository identifiers. No domains registered, no packages published, and no public repositories created.

---

## 1. Executive Summary

Across web-indexed searches of GitHub, Visual Studio Code Marketplace, npm, PyPI, CTAN, USPTO/trademark records, and common top-level domains, **no exact conflict was found for `PalimTeX` / `palimtex`**.

However, **three adjacent or phonetic near-collisions** were identified and must be monitored or verified through direct registry APIs / trademark counsel prior to public distribution:

1. **`palimpsest` on Typst Universe (`@preview/palimpsest`)** — A Typst package for managing manuscript revisions, tracked changes, and peer-review response letters. Different ecosystem (Typst vs. LaTeX) and different word (`palimpsest` vs. `PalimTeX`), but shares the exact same "palimpsest + academic manuscript revision" metaphor.
2. **`palimpsests` on PyPI** — A local-first LLM inference engine with tamper-evident audit trails. Different name and domain, low confusion risk.
3. **`Palmtech` (`palmtech.com`)** — Commercial home-inspection report software. Phonetic near-miss only (`Palmtech` vs. `PalimTeX`); completely unrelated industry/class.

**Recommendation:** Proceed with **PalimTeX** as the working and target brand name. Perform final live registry & WHOIS checks and a formal USPTO TESS / EUIPO / WIPO trademark search immediately prior to public launch.

---

## 2. Registry & Channel Investigation

Evidence classifications follow project standards:
- **Verified through hands-on testing** (direct local/live query)
- **Verified through source inspection** (direct inspection of repository/package files)
- **Documented but not independently tested** (verified via public web index/documentation)
- **Not found** (no matching entry surfaced in search; does **not** prove non-existence of private, unindexed, or newly registered entries)
- **Uncertain** (requires live registry API / legal check outside current sandboxed session)

| Channel | Checked Identifier(s) | Findings | Evidence Classification | Follow-Up Before Public Launch |
|---|---|---|---|---|
| **GitHub** | `palimtex`, `PalimTeX`, `palimtex-review`, `palimtex-mcp` | No indexed public repositories or organizations matching `palimtex`. | Not found (web index) | Verify exact GitHub org/repo slug availability (`github.com/palimtex` or personal namespace) via live GitHub check. |
| **VS Code Marketplace & Open VSX** | `PalimTeX`, `palimtex` | No indexed VS Code or Open VSX extension named `PalimTeX` or `palimtex`. | Not found (web index) | Verify publisher ID + extension ID (`<publisher>.palimtex`) on both Marketplace and Open VSX before publishing. |
| **npm** | `palimtex`, `palimtex-cli`, `palimtex-mcp`, `@palimtex/*` | No indexed npm packages matching `palimtex`. | Not found (web index) | Run `npm view palimtex` and check `@palimtex` org scope availability before publishing. |
| **PyPI** | `palimtex` | No exact match. Adjacent packages found: `palimpsests` (LLM audit trail), `palimpsest-client`, `palimpsest-qr`. | Not found (exact) / Documented (adjacent) | Only relevant if Python bindings/distribution are ever added; low priority since core is TypeScript/Node. |
| **CTAN / LaTeX Packages** | `palimtex`, `palimpsest` | No prominent CTAN LaTeX package named `palimtex` or `palimpsest`. Note: Typst Universe hosts `@preview/palimpsest` (`0.1.0`) for manuscript revision/response-letter bundling. | Not found (CTAN) / Documented (Typst Universe) | PalimTeX intentionally does **not** require a LaTeX macro package in canonical `.tex`, so CTAN conflict risk is minimal; keep clear distinction from Typst's `palimpsest` if Typst support is explored in P2. |
| **Software Trademarks** | `PalimTeX`, `PALIMTEX`, `TeX` | No indexed USPTO trademark record for `PalimTeX`. Note: `"TeX"` is a registered trademark of the American Mathematical Society (AMS) with established community guidelines permitting descriptive/derivative tool names (e.g., LaTeX, BibTeX, LyX, OpenTeX, Overleaf TeX tools) without falsely implying AMS endorsement. `Palmtech` is an unrelated home-inspection mark. | Uncertain (no direct USPTO TESS / WIPO API query run) | Run formal USPTO TESS, EUIPO, and WIPO Global Brand Database searches for Class 9 (downloadable software) and Class 42 (SaaS/dev tools) before public release. Include standard non-affiliation notice with AMS/TeX. |
| **Domain Names** | `palimtex.com`, `palimtex.dev`, `palimtex.org`, `palimtex.io` | No active websites or indexed pages found for any of the four domains. | Not found (web index) / Uncertain (WHOIS not queried) | Check live registrar/RDAP availability before any public announcement; do **not** register without explicit user approval. |

---

## 3. Proposed Identifiers

The proposed identifier scheme is clean, consistent, and free of observed exact collisions:

| Artifact | Proposed Identifier | Notes |
|---|---|---|
| **Project / Brand** | `PalimTeX` | Stylization matches LaTeX/BibTeX convention; plain ASCII `palimtex` for CLI/packages. |
| **Monorepo** | `palimtex` | Single repository housing extension, core, CLI, optional MCP, and companion skill. |
| **VS Code Extension Display Name** | `PalimTeX` | Marketplace ID: `<publisher>.palimtex` (TBD based on chosen publisher namespace). |
| **Companion Agent Skill** | `palimtex-review` | Compliant with Agent Skills spec (`a-z0-9-`, 1–64 chars, matches folder name per `wyc79/skill-skill`). |
| **Local CLI Binary** | `palimtex` | Bundled inside the extension and installable standalone via npm (`palimtex` or `@palimtex/cli`). |
| **Optional MCP Server** | `palimtex-mcp` | Thin wrapper around shared core (or `palimtex mcp` subcommand to reduce binary sprawl). |
| **Project Metadata Directory** | `palimtex/` | Visible project-local directory (see `docs/architecture/system-design.md` for Git-tracked vs. Git-ignored split). |

---

## 4. Remaining Risks & Mitigations

1. **Unindexed / Private Conflicts:** Web search cannot see unindexed domains (parked without web content), pending trademark applications, or private GitHub repositories. Direct RDAP/registry queries are required before announcement.
2. **Typst `palimpsest` Proximity:** Because Typst's `@preview/palimpsest` targets academic manuscript revision, PalimTeX's documentation should clearly differentiate its non-intrusive, canonical-source-preserving LaTeX architecture (zero inline revision macros vs. `palimpsest`'s inline `#add`/`#del`/`#rep` macros).
3. **AMS `TeX` Naming Convention:** Follow standard LaTeX ecosystem etiquette—do not claim official TeX/LaTeX Project affiliation and avoid styling the logo with the exact protected TeX lion artwork.
