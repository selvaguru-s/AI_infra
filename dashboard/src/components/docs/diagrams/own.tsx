// Diagrams for the own-model pages (guide and reference). Facts: decisions.md F1-F16 (collection, price and refund, quality check, rollout, versions).
import { Flow, Ladder } from "./primitives";

export function OwnModelPath() {
  return (
    <Flow id="own-model-path" title="From your traffic to your own model"
      caption="Each step is yours to start. Nothing moves to the next step on its own, and your own model answers real requests only after you press Go live."
      steps={[
        { title: "Collect", text: "You switch on a copy of this project's chat requests. Personal data is masked before it is saved.", tag: { text: "you switch it on", tone: "neutral" } },
        { title: "Build a dataset", text: "Cleaned and de-duplicated; about 10% is held back for checking and never trained on." },
        { title: "Ask for a model", text: "Pick the dataset, a base model and the model it will replace. We send a price." },
        { title: "Accept the price", text: "The training price is taken from your credit.", exits: [{ text: "full refund if it ends before it is live", tone: "good" }] },
        { title: "We train it", text: "Our team trains it and delivers it. It is switched on only for the quality check." },
        { title: "Quality check", text: "It answers the held-back examples next to the model it replaces, and a judge scores both.", exits: [{ text: "not good enough: it stays off", tone: "warn" }] },
        { title: "Go live", text: "Send 5%, then 25%, then 100% of the requests to it. Roll back any time." },
      ]}
      loopBack="Later: train a new version on newer data. The old version keeps answering until the new one is live." />
  );
}

export function RolloutOrder() {
  return (
    <Ladder id="rollout-order" title="Which rule answers a request when two versions are live"
      caption="Rules are tried in order, lowest number first. A rule with a share only takes the requests that fall inside its share; every other request moves on to the next rule."
      topLabel="tried first" bottomLabel="tried last"
      levels={[
        { title: "Version 2's rule (priority 90, 25%)", text: "Takes about a quarter of the requests. Which ones is decided by a number from 0 to 99 worked out from each request." },
        { title: "Version 1's rule (priority 100, 100%)", text: "Takes every request that version 2 did not take." },
        { title: "No rule applies", text: "The model name in the request is used as sent. If your own model cannot answer, the public model it replaces answers instead." },
      ]} />
  );
}
