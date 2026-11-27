// Sources: decisions.md F7-F16 (base models, requests, savings estimate, quote and refund, self-hosted provider, delivery and fallback, quality check, shadow test, rollout, versions);
// training/README.md. Everything below has been tested against stand-ins; no model has been trained on a real GPU yet (module F19).
import Link from "next/link";
import { Callout } from "@/components/docs/callout";
import { OwnModelPath } from "@/components/docs/diagrams";

export default function OwnModels() {
  return (
    <>
      <p>
        If one job is a big part of your bill (answering the same kind of support question, tagging tickets, extracting fields), a small model trained on your own examples can do that one job for less money, faster, or better than a general model.
        An <strong>own model</strong> is that model: trained on your project&apos;s data, served by us, called by a name only your organization can use, and backed up by the public model it replaces.
      </p>

      <OwnModelPath />

      <h2>1. Get the data ready</h2>
      <p>
        Switch on collection for the project, let it gather real conversations, and build a training dataset. Details, masking and deleting are on <Link href="/docs/guides/training-data">Training data</Link>.
        Each base model needs a minimum number of training examples and takes at most a maximum; the request form shows both and says which models your dataset fits.
      </p>

      <h2>2. Ask for a model</h2>
      <p>
        On <Link href="/own-models">Own models</Link>, <em>Ask for an own model</em>. You choose the dataset, the public model it will replace, and a goal (cheaper, faster or better). We recommend a base model that fits your data and show why the others do not.
        A box shows what it could save on your last 30 days of real traffic. That figure is an estimate: it assumes the same traffic and answer lengths.
      </p>
      <p>Sending the request <strong>locks the dataset</strong> so it cannot change while it is trained on. To use different data later, make a new version of the dataset.</p>

      <h2>3. The price, and what is charged</h2>
      <ul>
        <li>We look at the dataset and send a <strong>price</strong>: a training price (charged once) and per-token prices for the model. Nothing starts until you accept, and only owners and admins can accept.</li>
        <li><strong>These prices are final.</strong> We add no markup on top of them. Your own model costs what the quote says per token.</li>
        <li>The training price is taken from your credit when you accept, so you need at least that much credit. A $0 quote is accepted and charged nothing.</li>
        <li><strong>You get all of it back</strong> if the request ends before the model is live: you cancel before training starts, we decline it, the training fails, or the quality check below fails. There are no partial refunds. A model that was live and is retired later keeps its charge.</li>
      </ul>

      <h2>4. We train it</h2>
      <p>
        Our team trains a small adapter on your dataset by hand and puts it on a server we run. When it is delivered it exists but is <strong>switched off for your apps</strong>: only the quality check can reach it.
        The request page shows the status all the way, and each step is in its history.
      </p>

      <h2>5. The quality check</h2>
      <p>
        Before your model can go live, it answers the examples that were <strong>held back</strong> from training, next to the model it replaces, and a judge model scores both answers. The model passes when its average score is no more than <strong>0.05</strong> below the other model&apos;s (on a 0 to 1 scale).
        It does not pass on thin evidence: if too few answers could be scored, the result is an error, not a pass.
      </p>
      <ul>
        <li>The check is charged to your credit like any evaluation, and is <strong>capped at $2</strong>.</li>
        <li>A model that fails stays off. If we cannot fix it, the request is marked failed and refunded in full. If a check could not finish (for example, the credit ran out) we can run it again.</li>
        <li>A dataset with no held-back examples has no check. We then release a model only after our own review, and the page says it was released after a review.</li>
      </ul>

      <h2>6. Go live, step by step</h2>
      <p>
        When the check passes, we switch your model on and the request page gets a <strong>Rollout</strong> card. Nothing changes for your traffic until you use it:
      </p>
      <ul>
        <li><strong>Send 5%</strong> or <strong>25%</strong> of the requests for the replaced model to your own model. The rest keep going to the old one.</li>
        <li>While it runs, two quality monitors judge both models so you can compare the scores. They are charged to your credit (at most $1 a day each).</li>
        <li><strong>Send all requests (100%)</strong> when you are happy. It asks first.</li>
        <li><strong>Roll back</strong> at any time. Requests go back to the old model within about a minute.</li>
      </ul>
      <p>You can also call your model by its name from the API and the Playground at any time after it is live, whatever the rollout says.</p>

      <h2>If your own model cannot answer</h2>
      <p>
        The public model it replaces answers instead, so a server problem never reaches your users as an error. That request is logged, and charged, as the public model at its normal price. The answer&apos;s headers say which model really answered (<code>x-model-used</code>).
      </p>

      <h2>The shadow test</h2>
      <p>
        A small share of your <em>real</em> collected requests (2% by default, up to 100 a day) is replayed against your model afterwards, and a judge compares its answer with the one the old model gave: better, about the same, or worse.
        It never touches live traffic, so it cannot slow it or break it. The card on the request page shows the result, today&apos;s use and what it has cost (charged to your credit). Under 20 judged answers it says that is too few to say much.
      </p>

      <h2>New versions</h2>
      <p>
        Your traffic changes. On a live model, <em>Request a new version</em> trains it again on a newer dataset, with the same base model and goal. It is a new request with its own price, and it is named <code>-v2</code>, <code>-v3</code> and so on.
        Version 1 keeps answering while version 2 is checked, and its check also scores version 1 on the same examples, so you see how they compare. You can roll version 2 out next to version 1 and roll it back to version 1.
        When version 2 is fully live, you can retire version 1.
      </p>

      <h2>Retiring a model</h2>
      <p>Retiring switches the model off and removes any rollout rule that sends requests to it, in the same step. Requests go back to the public model.</p>

      <Callout kind="beta" title="Still early">
        Everything on this page has been tested with stand-ins for the servers and the judge. <strong>No model has been trained on a real GPU yet</strong>: the first real run is still ahead. Expect the first customers to work closely with us, and check the savings and the quality of the first model carefully before sending it all your traffic.
        The details of every number here are in the <Link href="/docs/developers/own-models">Own models reference</Link>.
      </Callout>
    </>
  );
}
