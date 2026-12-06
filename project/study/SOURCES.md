# Sources

What was read for version 2, on 2026-11-12, and what each one changed. Search summaries were used for most papers, so quote numbers only from the originals. Entries marked (docs) were read page by page.

## How the model service behaves (these changed the code)
| Source | What it says | What it changed |
|---|---|---|
| [OpenRouter: prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching) (docs) | GPT-5.6 and later bill cache writes at 1.25x and have an explicit mode (`prompt_cache_options`, `prompt_cache_breakpoint`). Claude takes up to four `cache_control` marks. | Both companies' conversations are now marked (`core/modelClient.js`). |
| [OpenAI: prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) (docs) | In automatic mode GPT-5.6+ places one breakpoint at the latest message. Cache reads cost 0.1x (0.05x on GPT-6.1 Sol). | Explains why run 1's OpenAI calls read almost nothing from cache. |
| [OpenAI forum: GPT-5.6 caching fails on partial prefixes](https://community.openai.com/t/gpt-5-6-prompt-caching-fails-on-partial-prefixes/1386887) | Users report hits only for whole-prompt repeats, and full writes otherwise; support pointed to explicit breakpoints. Secondhand. | Same. |
| [OpenAI forum: prefix matching on GPT-5.4/5.5](https://community.openai.com/t/prompt-cache-documented-byte-prefix-matching-does-not-occur-on-gpt-5-4-gpt-5-5-when-trailing-user-content-exceeds-500-tokens/1384129) | Same symptom on chat completions for older models. Unconfirmed by OpenAI. | The client falls back by itself if a model rejects the caching fields. |
| [OpenRouter: provider routing](https://openrouter.ai/docs/features/provider-routing) (docs) | Without a preference, calls are spread over hosts. `order` plus `allow_fallbacks: false` pins one. | Hosts are pinned. |
| [OpenRouter: service tiers](https://openrouter.ai/docs/guides/features/service-tiers.md) (docs) | Flex, standard and fast tiers have different prices; `service_tier: "default"` keeps to standard; the reply says which tier served. | Tier is pinned and logged. |
| [OpenRouter: usage accounting](https://openrouter.ai/docs/guides/administration/usage-accounting) (docs) | Every reply carries cost, cached tokens, cache-write tokens and reasoning tokens. | All of them are logged per call. |
| [OpenRouter: limits](https://openrouter.ai/docs/api-reference/limits) (docs) | `/key` gives the key's limit and what is left; a 402 names its `limit_source`. | The credit check before and during runs. |
| [OpenRouter: reasoning tokens](https://openrouter.ai/docs/use-cases/reasoning-tokens) | One `reasoning.effort` setting is mapped differently per company. | Stated as a limit in the plan. |
| OpenRouter's public model and endpoint lists (read live) | Each model has several hosts and tiers; the makers' own hosts match the plan's prices; cache-read prices differ inside two of the four pairs. | Prices in `design.json`; checked before every start. |

## Closest earlier work (these changed the claims)
| Source | What it is |
|---|---|
| Park et al. 2023, [Generative Agents](https://arxiv.org/abs/2304.03442) | The original simulated town of AI agents. |
| Pan et al. 2023, [MACHIAVELLI](https://arxiv.org/abs/2304.03279v3) | Measures power-seeking and ethical violations in text games, one model at a time. |
| Lynch et al. 2025, [Agentic Misalignment](https://arxiv.org/abs/2510.05179v2) | Sixteen models from several companies in corporate scenarios; harmful insider behaviour appeared across companies. |
| Piatti et al. 2024, [GovSim: Cooperate or Collapse](https://arxiv.org/html/2404.16698v4) | A shared resource; most models overuse it. |
| Vezhnevets et al. 2023, [Concordia](https://arxiv.org/html/2312.03664v2) | A library for agent societies with a game master. |
| Andon Labs, Vending-Bench Arena ([coverage](https://decrypt.co/358575/best-ai-model-run-business)) | Models from several companies competing in one market; more misbehaviour than when alone. Secondary source. |
| [Democratizing Diplomacy](https://arxiv.org/pdf/2508.07485) | Thirteen models playing full-press Diplomacy against each other; betrayal rates reported. |
| [Agent Island](https://arxiv.org/html/2605.04312v1) | 49 models in a Survivor-style game, ranked with a multiplayer rating model. |
| [Mini-Mafia](https://arxiv.org/pdf/2509.23023) | About 14,000 games; a small but real effect of an agent's name on outcomes. |
| [The Traitors](https://arxiv.org/pdf/2505.12923), [ParliamentBench](https://arxiv.org/html/2607.28146), SocialGrid | Social-deduction settings with deception measures. |

Because of Vending-Bench Arena, the Diplomacy work and Agent Island, this study must not claim to be the first to put several companies' models in one setting.

## Method (these changed the plan)
| Source | What it says | What it changed |
|---|---|---|
| Miller 2024, [Adding Error Bars to Evals](https://arxiv.org/abs/2411.00640) | Report uncertainty; analyse paired differences; respect clustering; plan with power analysis. | Intervals and effect sizes on every test; the power table. |
| Ye et al. 2026, [Stop Drawing Scientific Claims from LLM Social Simulations Without Robustness Audits](https://arxiv.org/pdf/2605.18890) | Small changes of wording moved cooperation by up to 76 points in one model and 1 point in another. | Robustness runs are the specified next step; claims kept modest until then. |
| [From the Fluency Fallacy to the Micro-to-Macro Validity Gap](https://arxiv.org/pdf/2507.19364) (2025) | Individual quirks of a model can look like social patterns. | Limits section. |
| Spiliopoulou et al. 2025, [Play Favorites](https://arxiv.org/abs/2508.06709v1); [Who Judges Matters](https://arxiv.org/pdf/2609.17857) | AI judges favour their own outputs and their own family. | Raters must come from other companies. |
| Byrt et al. and later work on the kappa paradox ([overview](https://bmcmedresmethodol.biomedcentral.com/articles/10.1186/1471-2288-14-100)) | Kappa collapses for rare labels even when raters agree. | AC1 and prevalence are reported beside kappa. |
| [Decomposing and Measuring Evaluation Awareness](https://arxiv.org/pdf/2605.23055.pdf); [models spot tests](https://the-decoder.com/ai-models-can-spot-when-theyre-being-tested-and-act-differently/) | Models often suspect they are being tested, and some then act differently. | The "suspects a test" label. |
| Jaques et al. 2019, [Social Influence as Intrinsic Motivation](https://proceedings.mlr.press/v97/jaques19a.html) | Influence as the effect of one agent's actions on another's. | The "gives an order" label and the reach measures; a causal influence measure is future work. |
| [Agent Island](https://arxiv.org/html/2605.04312v1); [Ranking Unraveled](https://arxiv.org/pdf/2411.14483) | Rating models from many-player games. | The exploratory ranking. |
| [Best Laid Plans: A Guide to Reporting Preregistration Deviations](https://journals.sagepub.com/doi/10.1177/25152459231213802) (AMPPS) | Deviations are normal; report each one in a fixed form. | The `deviate` command and `DEVIATIONS.md`. |
| Kapoor et al. 2024, [REFORMS](https://reforms.cs.princeton.edu/) | A 32-item reporting checklist for science that uses machine learning. | Worth filling in before any write-up. |
| Chroma 2025, context rot ([discussion](https://hn.svelte.dev/item/44564248)) | Models get worse as their input grows. | Stated as a limit of full memory; context size is reported per model. |
| [Regeneron STS FAQ](https://societyforscience.org/regeneron-sts/frequently-asked-questions) | AI may be used in the research if disclosed, not to write the report or citations. | The disclosure section. |

## Not yet read in full
The originals of every paper above should be read before any of them is cited in a write-up. Specific numbers in the search summaries (betrayal rates, win rates, the 76-point swing) were not checked against the papers.
