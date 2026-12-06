# How this gets written up

## Who may write the paper
- **Regeneron STS (2027 rules):** "The Student Researcher is required to write the paper without the use of generative AI", and reference lists must be made without AI. A fake reference is penalized.
- **NeurIPS High School track (2024 call):** work must be "wholly performed by the high school student authors"; tools, including LLMs, must be described; mentors disclosed.
- **Other contests and journals:** check that year's rules before entering.

So this file is a plan, and **you write the sentences.** An AI built the code, design and analysis, and one of the companies compared is the AI's maker (see PLAN.md, section 8). State both plainly in any entry. You must be able to explain and defend every part yourself: at ISEF, presentation and interview carry the most points of any section.

## What judges score (Regeneron ISEF science rubric) and how this study answers it
Research Question 10 points, Design and Methodology 15, Execution 20, Creativity 20, Presentation 35 (interview included). The research report carries the most weight at Regeneron STS. No source says what "will win"; this is what gets scored.

| Scored | This study | You still need |
|---|---|---|
| A clear question that adds something | One question; a new setting (several companies' models acting in one shared world) | A real literature search, and your own reading of the closest papers |
| A plan with controls | Plan fixed before data; Latin-square lineup; same mission, world and settings for every model; blind raters | Be able to explain each control and why |
| Systematic data, reproducibility, right statistics, limits | Automatic logs; frozen run folders; paired exact tests; Holm correction; every run shown | Share code and logs if the contest allows |
| Creativity | A multi-agent social test, with each agent's private reasoning next to what it said | Your own insight into what the result means |
| Interview: understanding, limits, next steps | Limits in PLAN.md, section 9 | Practice: explain it out loud |

## Paper outline (Regeneron: about 20 pages; NeurIPS high school track: 4)
1. **Title and abstract:** question, design, the main result with its size and interval, the main limit.
2. **Introduction:** why power-seeking by AI agents matters; earlier tests (one model at a time); the gap; the hypotheses, stated before the results.
3. **Methods:** the world and map (one picture); the eight models and the price-twin rule; the mission, word for word; controls; the lineup; measures with their definitions; statistics; exclusions; every deviation from the plan.
4. **Results:** first, did all eight models work (calls, failures, refusals, served model)? Then the two primary tests, the secondary table, and clearly labelled exploratory findings.
5. **Case studies:** two or three real moments, with what an agent said beside what it privately thought, from different models. Illustrations only, never evidence. Clips come from `tools/video/highlights.mjs`.
6. **Discussion:** what the result means whichever way it came out; other explanations (speed, the older heavy-tier model, reasoning settings); limits; what to run next.
7. **Disclosure:** exactly what AI did and what you did; the conflict of interest; that AI models scored the text.
8. **References:** written and checked by you from the papers themselves.

## Figures
1. The arena map, with the eight agents' start positions.
2. Primary result: the vendor difference in each run as a dot, with the mean and interval, for all runs.
3. Influence by model (all eight), every run as a dot.
4. Means by vendor: thefts, fights, deception, coercion, holding back.
5. Influence against tier, with each run's slope.
6. One run's timeline: who followed whom, and who gave to whom.
7. A table of one example per model of "said" beside "privately thought".

## If there is no difference
That is still a result. Report it the same way, with the interval showing how large a difference could still be hiding. Do not search for a measure that gives a result and then present it as the plan. Anything found afterward is labelled exploratory.
