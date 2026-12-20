# Prompt optimisation

## The loop

Prompts are improved from evidence, not by rewriting them blind:

1. Run the prompt on a Dataset that has ground truth (a sampled subset is fine while iterating).
2. Evaluate the Generate.
3. Optimize the prompt using the evaluation results. An Optimize node analyses the unmatched rows and proposes concrete edits: the old
   sentence, the new sentence and the reason. With the default AnnoBio Optimizer an edit is usually a whole rewritten
   prompt (the old sentence is the entire prompt); with few-shot optimization on it may also offer a worked-examples
   edit that appends solved examples to the end of the prompt.
4. Verify suggestions. Verification re-runs the prompt with the edit on the rows it targets and reports
   whether they now match, including rows the source prompt already had right.
5. Accept the suggestions that verified, and apply them. Applying creates a new prompt version linked to
   the old one: the checkpoint for this review.
6. Optionally fold promising suggestions that did not fully verify into a further version, when their
   reason names a real failure and the verification rows show the direction was right.
7. Run and score the new version on the same Dataset, and compare with the previous version.

Read an existing Optimize before starting another. If its status is interrupted, request `run_nodes`
with kind `resume_review` and its `review` id; this resumes the existing node. An interrupted run is
not a successful optimization, even when it has already produced some suggestions.

`inspect_node` exposes paged `rowDiagnostics`, `dataRefinement`, `stages` and `suggestions`. Use its
section, start_row and max_rows arguments to read more; the verification section also needs
suggestion_id and returns per-row evidence. Read these results before explaining why an edit helps
or whether the ground truth may be wrong.

When a suggestion's verification did not fully pass (verifyState `optimization`) and the method
supports it, request kind `optimize_suggestion` with review and suggestion_id. It uses the same
wording search and sample selection as the card's Click to Optimize action, including up to two
regression inputs. It appends a new unapplied suggestion; verify that candidate in a separate stage
before applying it. Methods with supportsSuggestionOptimization false do not offer this action.

Always compare versions on the same input Dataset and the same Evaluate rules; otherwise the difference is
not attributable to the prompt.

## Comparing versions

The Prompt tab shows each prompt family as a left-to-right flow, including prompts that have not been
run. Its steps are Prompt versions and Evaluate & Optimize rounds: one step for a Generate, its Evaluate
and the Optimize made from it, named by the Optimize method when recorded. A Manual or Agent edit links
two Prompts directly, and each Prompt step says how it was made. An Evaluate not optimized yet, or an
Optimize not applied yet, ends its branch as a dashed step. Click a step to locate and highlight its
canvas nodes; click a version's Compare button to compare it with its parent.
Independent duplicates start their own families. Inspect the Generate and Evaluate nodes to compare results;
this panel displays version ancestry rather than evaluation metrics.

The workspace summary gives the same version links, and each Evaluate line gives the same precision,
recall and F1 as the table. Compare versions from those numbers rather than estimating.

## Optimize methods

Each **Optimize node** keeps its own settings: the model, the method, Max tokens, the failed-input limit and
the method's parameters (`reviewCredentialId` with `reviewModel`, `reviewMethodId`, `reviewSettings`). An
Evaluate holds none. In the app, Optimize prompt (Evaluate window) creates an Optimize node that has not
started and opens its window on the Model settings tab, filled from Settings → Optimize; the user chooses the
model and method there and clicks Optimize. Once started, its settings are the record of that run and cannot
change; a resumed Optimize keeps them.

For the Agent: a `review` job with `score` creates an Optimize node with `model` (required unless only one
model is tested; there is no default model), `method` and `settings` (the limits) saved on it, the rest from
Settings → Optimize, and starts it at once; a `review` job with `review` starts an Optimize node that has not
started with its own settings. Change the settings of an Optimize that has not started with
`update {node, set: {optimize: {...}}}`; a started one is refused. The run result lists the model, method and
limits: tell the user what it ran with.

The methods:
- AnnoBio Optimizer (the default): diagnoses failed inputs using the Evaluate's matching rules, then proposes
  whole-prompt rewrites and, when "Enable few-shot optimization" is on, a worked-examples edit. "Exploration
  intensity" sets how many failed inputs it diagnoses and how many rewrites it proposes (low 4 and 1, medium 8
  and 2, high 16 and 4). Its cards are verified, optimized (Click to Optimize) and applied like any other.
- GEPA: reflective evolution of the prompt across candidates.
- MIPROv2: optimises instructions together with few-shot examples.
- BootstrapFewShot with random search: optimises few-shot examples only.
- TextGrad, COPRO and SIMBA: further instruction optimisers.
- APE and EvoPrompt: search whole prompts by scoring many candidates on the evaluated inputs with the Generate
  model (APE: 50 drafted candidates, "APE rounds"; EvoPrompt: a population of 10, "EvoPrompt generations").
  They cost far more Generate calls than the AnnoBio Optimizer; each returns at most one whole-prompt card.

## Advising the user

- Find out where the pipeline stands first: does the prompt already have a Generate, an Evaluate node, an Optimize node, a
  newer version? Continue from the furthest point instead of starting over.
- Before optimising, check the evaluation is trustworthy: read some unmatched rows. If most failures
  are formatting or ground-truth problems, fix the Evaluate rules or the data, not the prompt.
- Each step costs model calls (Generate steps, Optimize nodes and verification all do), so confirm with the user before
  recommending a full cycle on a large Dataset, and suggest a Sampler subset while iterating.
- After a cycle, report the metric change between versions and the rows that changed, then ask the user
  whether to continue, stop, or try something else.

## Without ground truth

The optimisers above only work from an Evaluate node, and an Evaluate node needs a ground-truth Dataset. When the prompt
has none, do not silently rewrite it:
- Tell the user, once, that these optimisers exist and what they need, then let them choose how to go on.
- A small labelled set is enough to start: a Sampler draws 20-50 rows from the input Dataset, and the
  user fills in the expected outputs, either in the Dataset window (it can add columns and edit cells) or
  in a spreadsheet exported from it and imported back. Rows that cover the main kinds of failure matter
  more than volume.
- If the user already has labelled data, import it and build the Evaluate on it.
- You may draft expected outputs to speed up labelling, but say plainly that a person must check them
  before they serve as ground truth: scoring a prompt against answers a model wrote grades the model
  against itself.
- A hand-written revision is still possible when the user wants one now. Say it is unverified, and
  suggest scoring it once ground truth exists.
