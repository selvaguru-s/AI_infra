// Diagrams: quality and the saving loop. Sources: decisions.md 3.7a-c (versions and labels), 3.8 (datasets frozen), 3.9 (evaluations), 3.10 (monitors), 3.12a (blend k = 50), 3.12b and
// gateway/internal/advisor/advisor.go (0.02 / 30% / 0.05 / 1.10 / 30 samples / 20 requests / 3 options), dashboard/src/lib/trial-math.ts (10%, 7 days, 30 judged answers, 0.02), gateway/internal/suggest (weekly job).
import { SplitBar } from "./primitives";
import { Workflow } from "./workflow";

export function PromptVersions() {
  return (
    <Workflow id="prompt-versions" title="Versions and the 'production' label" cw={176} rh={108}
      desc="Saving a version does not change live traffic. Moving the production label does. If something is wrong, moving the label back is a rollback."
      nodes={[
        { id: "save", label: "Save a new\nversion", sub: "versions never change\nonce saved", kind: "start", col: 0, row: 0 },
        { id: "same", label: "Live traffic is\nunchanged", sub: "production still\npoints to the old one", col: 1, row: 0 },
        { id: "move", label: "Move the\nproduction label", sub: "to the new version", col: 2, row: 0 },
        { id: "live", label: "Live traffic now\nuses the new version", kind: "good", col: 3, row: 0 },
        { id: "prob", label: "A problem?", kind: "decision", col: 4, row: 0 },
        { id: "back", label: "Move the label back", sub: "that is a rollback", col: 4, row: 1 },
      ]}
      edges={[{ from: "save", to: "same" }, { from: "same", to: "move" }, { from: "move", to: "live" }, { from: "live", to: "prob" }, { from: "prob", to: "back", label: "yes", tone: "bad", sides: "bt" }, { from: "back", to: "move", label: "to the old version", sides: "lb" }]}
      words={["Save a new version. It gets the next number and never changes afterwards (the very first version gets the production label automatically).", "Live traffic is unchanged: production still points at the old version.", "Move the production label to the new version: this is a promotion.", "Live traffic now uses the new version.", "If there is a problem, move the label back to the old version: that is a rollback."]} />
  );
}

export function EvalPipeline() {
  return (
    <Workflow id="eval-pipeline" title="From examples to a decision" cw={152} rh={112}
      desc="A dataset of real examples is run through the models you pick, a judge scores every answer, you read the report and then you decide whether to switch or keep your current model."
      nodes={[
        { id: "ds", label: "Dataset", sub: "real examples;\nfrozen after use", kind: "start", col: 0, row: 0 },
        { id: "pick", label: "Pick the models", sub: "cost estimate and\na cost cap first", col: 1, row: 0 },
        { id: "run", label: "Every model\nanswers every\nexample", sub: "cache off", col: 2, row: 0 },
        { id: "judge", label: "A judge scores\neach answer", sub: "0 to 1, your rubric", col: 3, row: 0 },
        { id: "rep", label: "The report", sub: "score · speed · cost\n· worst cases", col: 4, row: 0 },
        { id: "dec", label: "You\ndecide", kind: "decision", col: 5, row: 0 },
        { id: "sw", label: "Switch", sub: "a click from you", kind: "good", col: 5, row: 1 },
        { id: "keep", label: "Keep the current\nmodel", kind: "end", col: 5, row: -1 },
      ]}
      edges={[{ from: "ds", to: "pick" }, { from: "pick", to: "run" }, { from: "run", to: "judge" }, { from: "judge", to: "rep" }, { from: "rep", to: "dec" }, { from: "dec", to: "sw", label: "good enough", tone: "good", sides: "bt" }, { from: "dec", to: "keep", label: "not yet", sides: "tb" }]}
      words={["Start from a dataset of real examples (it freezes when the first evaluation uses it).", "Pick the models: the one you use now and the cheaper candidates. You see a cost estimate first and the run has a cost cap.", "Every model answers every example through the normal gateway path with the cache off, so the model is really measured.", "A judge scores each answer from 0 to 1 against your rubric; a judge that fails shows as unscored, never as 0.", "Read the report: average score, speed and cost per model, and the worst cases.", "You decide: switch (a click from you) or keep the current model. Nothing is switched automatically."]} />
  );
}

export function QualityLoop() {
  return (
    <Workflow id="quality-loop" title="How quality is measured and used" cw={180} rh={100}
      desc="Live requests are measured by thumbs from users, a monitor and evaluations. The measurements are blended into model scores, which feed recommendations, automatic model choice and the quality-drop alert. Better choices change the next requests."
      nodes={[
        { id: "live", label: "Live requests", sub: "your apps keep running", kind: "start", col: 0, row: 1 },
        { id: "thumbs", label: "Thumbs from\nyour users", col: 1, row: 0 },
        { id: "mon", label: "A monitor judges\nabout 1% of requests", col: 1, row: 1 },
        { id: "evals", label: "Evaluations\nyou run", col: 1, row: 2 },
        { id: "scores", label: "Model scores", sub: "your data blends over\nour estimate", kind: "store", col: 2, row: 1 },
        { id: "rec", label: "Recommendations", kind: "good", col: 3, row: 0 },
        { id: "auto", label: "Automatic model choice", kind: "good", col: 3, row: 1 },
        { id: "alert", label: "Quality-drop alert", kind: "good", col: 3, row: 2 },
      ]}
      edges={[
        { from: "live", to: "thumbs" }, { from: "live", to: "mon" }, { from: "thumbs", to: "scores", sides: "rt" }, { from: "mon", to: "scores" }, { from: "evals", to: "scores", sides: "rb" },
        { from: "scores", to: "rec", sides: "rb" }, { from: "scores", to: "auto" }, { from: "scores", to: "alert", sides: "rt" },
        { from: "alert", to: "live", label: "better choices change the next requests", dashed: true, sides: "bb", via: [[3, 3], [0, 3]] },
      ]}
      words={["Your apps keep sending live requests.", "They are measured three ways: thumbs from your users, a monitor that judges about 1% of requests, and evaluations you run.", "The measurements are blended into model scores per model and kind of work (your own data counts more as it grows).", "The scores feed recommendations, automatic model choice and the quality-drop alert.", "Better choices change the next requests, which are measured again."]} />
  );
}

export function SavingsLoop() {
  return (
    <Workflow id="savings-loop" title="From a suggestion to a safe switch" cw={172} rh={112}
      desc="A recommendation needs 30 of your own samples on the current model. A 10% trial then runs for 7 days; if the new model is no more than 0.02 lower in judged quality you can apply it to all requests, otherwise discard it."
      nodes={[
        { id: "rec", label: "A recommendation", sub: "weekly or live", kind: "start", col: 0, row: 0 },
        { id: "enough", label: "30 samples of\nyour own?", kind: "decision", col: 1, row: 0 },
        { id: "eval", label: "Run an\nevaluation", col: 1, row: 1 },
        { id: "trial", label: "Try on 10%\nof traffic", sub: "a rule + 2 monitors", col: 2, row: 0 },
        { id: "wait", label: "Wait 7 days", sub: "30 judged answers\non each side", col: 3, row: 0 },
        { id: "cmp", label: "No more than\n0.02 lower?", kind: "decision", col: 4, row: 0 },
        { id: "apply", label: "Apply", sub: "a normal rule\nfor 100%", kind: "good", col: 5, row: 0 },
        { id: "disc", label: "Discard", sub: "rule deleted", kind: "bad", col: 4, row: 1 },
      ]}
      edges={[{ from: "rec", to: "enough" }, { from: "enough", to: "trial", label: "yes" }, { from: "enough", to: "eval", label: "no", sides: "bt" }, { from: "eval", to: "trial", sides: "rb" }, { from: "trial", to: "wait" }, { from: "wait", to: "cmp" }, { from: "cmp", to: "apply", label: "yes", tone: "good" }, { from: "cmp", to: "disc", label: "no", tone: "bad", sides: "bt" }]}
      words={["Start from a recommendation (found by the weekly check, or live on the page).", "If the current model has fewer than 30 scored samples of yours, run an evaluation first.", "Try on 10% of traffic: the gateway adds a rule for 10% of requests and two monitors judging both models.", "Wait 7 days and until there are 30 judged answers on each side.", "Compare: good enough if the new model's average is no more than 0.02 below the current one.", "You decide: Apply turns the trial rule into a normal 100% rule; Discard deletes the rule and puts everything back."]} />
  );
}

export function WeeklyTimeline() {
  return (
    <Workflow id="weekly-timeline" title="The weekly check" cw={178} rh={108}
      desc="Once a week a scheduled job looks for options. New ones are flagged and can raise an alert; you look and act; the alert resolves by itself. Next week, suggestions that stopped being true disappear."
      nodes={[
        { id: "job", label: "The weekly check\nruns", sub: "a scheduled job", kind: "start", col: 0, row: 0 },
        { id: "found", label: "New options\nfound?", kind: "decision", col: 1, row: 0 },
        { id: "flag", label: "Flag 'New this\nweek'", sub: "+ an alert if you\nset up the rule", col: 2, row: 0 },
        { id: "look", label: "You look", sub: "dismiss · mark seen ·\nevaluate · try 10%", col: 3, row: 0 },
        { id: "res", label: "The alert resolves\nby itself", kind: "good", col: 4, row: 0 },
        { id: "none", label: "Nothing new", kind: "end", col: 1, row: 1 },
      ]}
      edges={[{ from: "job", to: "found" }, { from: "found", to: "flag", label: "yes" }, { from: "found", to: "none", label: "no", sides: "bt" }, { from: "flag", to: "look" }, { from: "look", to: "res" }, { from: "res", to: "job", label: "next week: stale ones disappear", dashed: true, sides: "bb", via: [[4, 1.15], [0, 1.15]] }]}
      words={["Once a week a scheduled job runs the recommendation rules on every project's last 30 days.", "If there are new options they are flagged 'New this week' and, if you set up an alert rule, you are notified.", "You look: dismiss, mark all as seen, confirm with an evaluation, or try on 10%.", "Once none is new any more the alert resolves by itself.", "Next week, suggestions that stopped being true disappear; applied ones stay as history."]} />
  );
}

export function ScoreBlend() {
  const row = (n: number) => {
    const mine = Math.round((n / (n + 50)) * 100);
    return { label: `${n} measurements of your own`, parts: [{ name: "your measurements", pct: mine }, { name: "our starting estimate", pct: 100 - mine }] };
  };
  return (
    <SplitBar id="score-blend" title="Whose number is it? The blend Q = (n·Q_yours + 50·Q_ours) ÷ (n + 50)" rows={[row(10), row(50), row(200)]}
      caption="At 50 measurements your data and our estimate weigh the same. Recommendations and automatic choice use your own number only from 30 measurements on." />
  );
}

export function RecommendationRules() {
  return (
    <Workflow id="recommendation-rules" title="How a recommendation is decided" cw={176} rh={112}
      desc="A card needs at least 20 requests and 30 of your own scored samples. Every other model is compared: cheaper if at least 30 percent cheaper at quality no more than 0.02 lower, better if at least 0.05 higher at no more than 110 percent of the cost. Up to three options are shown."
      nodes={[
        { id: "start", label: "A kind of work", sub: "per model in use", kind: "start", col: 0, row: 0 },
        { id: "d1", label: "20 requests\nin 30 days?", kind: "decision", col: 1, row: 0 },
        { id: "d2", label: "30 scored samples\nof yours?", kind: "decision", col: 2, row: 0 },
        { id: "cmp", label: "Compare every\nother model", sub: "same tokens,\nlist prices", col: 3, row: 0 },
        { id: "d3", label: "Cheaper?", sub: "", kind: "decision", col: 4, row: 0 },
        { id: "cheap", label: "Option: cheaper", sub: "≥ 30% less, quality\nno more than 0.02 lower", kind: "good", col: 5, row: 0 },
        { id: "nocard", label: "No card", kind: "end", col: 1, row: 1 },
        { id: "evalq", label: "'Run an\nevaluation'", kind: "end", col: 2, row: 1 },
        { id: "d4", label: "Better?", kind: "decision", col: 4, row: 1 },
        { id: "better", label: "Option: better", sub: "≥ +0.05 quality at\n≤ 110% of the cost", kind: "good", col: 5, row: 1 },
        { id: "none", label: "No option", kind: "end", col: 4, row: 2 },
      ]}
      edges={[{ from: "start", to: "d1" }, { from: "d1", to: "d2", label: "yes" }, { from: "d2", to: "cmp", label: "yes" }, { from: "cmp", to: "d3" }, { from: "d3", to: "cheap", label: "yes", tone: "good" },
        { from: "d1", to: "nocard", label: "no", sides: "bt" }, { from: "d2", to: "evalq", label: "no", sides: "bt" }, { from: "d3", to: "d4", label: "no", sides: "bt" }, { from: "d4", to: "better", label: "yes", tone: "good" }, { from: "d4", to: "none", label: "no", sides: "bt" }]}
      words={["For each kind of work and model a project uses:", "Fewer than 20 successful requests in 30 days: no card.", "Fewer than 30 scored samples of your own on the current model: the card says 'run an evaluation' and offers no options.", "Otherwise every other model is compared on the same tokens at list prices.", "Cheaper: at least 30% cheaper with quality no more than 0.02 lower. Better: quality at least 0.05 higher at no more than 110% of the cost. A model that is both is offered as cheaper.", "Up to three options are shown, cheaper first (most saved first), then better ones."]} />
  );
}
