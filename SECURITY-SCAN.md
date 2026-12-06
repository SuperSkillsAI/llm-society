# Secrets scan

Run it again at any time with `npm run check` (`scripts/scan-secrets.mjs`). It looks for OpenRouter, Anthropic, OpenAI, NVIDIA, Google, GitHub, Hugging Face, Slack and AWS keys, private keys and bearer tokens. It scans every file the repo would publish (tracked or new, not git-ignored; gzipped logs are unpacked first) and every version of every file in the git history. It also checks for JSON web tokens. It prints only the file and the kind of secret, never the secret itself.

## Results (2026-12-05)
| What was scanned | Result |
|---|---|
| This repo's working tree, including run 1's unpacked logs and transcript | Clean |
| This repo's git history | Clean; it is a fresh history (DECISIONS.md D2) |
| The earlier Minecraft-prototype repo at `~/llm-society-sim`: all 21 commits on every branch, including generic `api_key = "…"`, `password`, `token` assignments and committed `.env`, `.pem` or `.key` files | Clean |
| The study's own git repo (`arena-study-v2/project/.git`) | It has no commits, so there is no history to leak |

## Allowed on purpose
The tests use three obviously fake values: `sk-or-v1-0123456789abcdef0123456789abcdef`, `sk-or-v1-abcdefghijklmnopqrstuvwxyz0123456789` and `Bearer not-the-token-at-all-000000000`. The scanner allows these by exact value. Anything else of the same shape fails the scan; this was checked with a planted canary key, which was then deleted.

## Where the real keys live (never in the repo)
- **OpenRouter key.** It is read from `OPENROUTER_API_KEY` or `project/secrets/openrouter-key.txt`, which `.gitignore` excludes. Run 1's key was on the owner's USB stick and was never copied into any project folder.
- **Other model settings.** These go in the shell or in `project/local/.env`, which is also git-ignored (`.env.example` lists the names, with no values).
- **Vercel.** The deploy token the Vercel CLI writes to `demo/.env.local`, and the project link in `demo/.vercel/`, are git-ignored and excluded from the upload (`demo/.vercelignore`). The live site returns 404 for both.

## Other personal data removed
- Absolute paths under the owner's home folder: 22 files before, none now.
- The owner's OpenRouter workspace name: it appeared in 36 places in run 1's logs as part of a credit error message. It is now `<workspace>` (`project/study/data/run-01/MANIFEST.json`).
- Two schema ids in `agent_infrastructure/schemas/` that pointed at a GitHub account URL.
