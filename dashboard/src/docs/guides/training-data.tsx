// Sources: decisions.md F1 (switch and consent), F2 (masker), F3 (collector), F4 (Training data page), F5 (dataset builder), F6 (teacher rewrite), F10a (operator export);
// dashboard/src/lib/training-terms.ts (the data-use note). The gateway collects in the background (never in the request path).
import Link from "next/link";
import { Callout } from "@/components/docs/callout";

export default function TrainingData() {
  return (
    <>
      <p>
        To train a model on your own work, the gateway can keep a copy of your project&apos;s real conversations. This page says exactly what is copied, what is hidden first, who can see it, how long it stays, and how to delete it.
        The copies are used for one thing only: building training datasets for <strong>your</strong> organization. See <Link href="/docs/guides/own-models">Your own model</Link> for what you can do with them.
      </p>

      <h2>It is off until you switch it on</h2>
      <p>
        Collection is a switch on the <Link href="/training">Training data</Link> page, one switch per project. Only owners and admins can change it. Before it turns on you read a short note about how the copies are used and accept it; every change is recorded with who made it and when.
      </p>

      <h2>What is copied</h2>
      <p>The gateway copies each <strong>successful text conversation</strong> of that project (the messages you sent and the answer you got, streaming or not) in the background. It never slows a request down: if the background queue is ever full, the copy is dropped, never the request.</p>
      <p>A request is <strong>not</strong> copied when it:</p>
      <ul>
        <li>uses tools, images or audio, or asks for several answers at once;</li>
        <li>was cut off (output limit, content filter, a broken or abandoned stream) or failed;</li>
        <li>was answered from the cache;</li>
        <li>came from our own tools (the Playground, evaluations and quality monitors), or is larger than 64 KB.</li>
      </ul>

      <h2>What is hidden first</h2>
      <p>
        Before anything is saved, a masking step replaces <strong>email addresses, phone numbers, card numbers, IBANs, IP addresses, passwords, tokens and API keys</strong> with placeholders such as <code>[EMAIL]</code> or <code>[CARD]</code>. The placeholder keeps its kind, so a model trained on the text still sees that an email stood there.
      </p>
      <Callout kind="warning" title="Masking can miss things">
        It only hides shapes it can recognise for sure. It does <strong>not</strong> hide names, street addresses, secrets written as ordinary sentences, or IPv6 addresses. Do not rely on it for anything you cannot have copied. If a project handles material like that, leave collection off.
      </Callout>

      <h2>How long it stays, and who sees it</h2>
      <ul>
        <li><strong>Retention.</strong> The copies follow your organization&apos;s retention period, the same as the request log (30 days unless you changed it). Datasets you build from them stay until you delete them.</li>
        <li><strong>On your side.</strong> Owners, admins, developers and analysts can look at the copies and download them (up to 10,000 at a time, as a JSONL file). Only owners and admins can delete.</li>
        <li><strong>On ours.</strong> When you ask for an own model, our operator can download the training and held-back files <em>only</em> while the request is priced, accepted or in training. Every download is written to a log that records who, when and how many examples. After the model is delivered we have no reason to hold the data and the download is closed.</li>
        <li><strong>Other customers.</strong> Nobody else sees them: every query is scoped to your organization and project.</li>
      </ul>

      <h2>Switching it off, and deleting</h2>
      <ul>
        <li><strong>Off</strong> stops new copies within about a minute. A copy already on its way when you switch off may still be saved. Copies already saved stay until they expire or you delete them.</li>
        <li><strong>Delete</strong> one copy, or all copies of the project, on the Training data page. It removes the training copy only: the request stays in your log, and datasets you already built are not changed (the confirmation says so).</li>
      </ul>

      <h2>From copies to a dataset</h2>
      <p>On the Training data page, <em>Build training dataset</em> turns the copies into a dataset you can look at and edit on the <Link href="/datasets">Datasets</Link> page. A build cleans in this order:</p>
      <ol>
        <li>drops answers you rated badly, or that scored below a minimum, if you ask for that (answers nobody scored are kept unless you require a score);</li>
        <li>drops exact duplicates, then near-duplicates (about 90% alike), keeping the better-scored one;</li>
        <li>balances the kinds of work and limits the size (at most 20,000 examples per build);</li>
        <li>holds back about 10% as a <strong>held-back set</strong>: examples the model never trains on, used afterwards to check it. A set of fewer than 10 examples holds none back and says so.</li>
      </ol>
      <p>Every build ends with a short report: what was read, kept and removed, and why.</p>

      <h3>Better answers with a stronger model (optional)</h3>
      <p>
        If many production answers are weak, a build can ask a stronger model (a <em>teacher</em>) to write the answer again. This is off by default and limited to teacher models we have checked are allowed to be used this way. The page shows an upper estimate of the cost, you confirm it with a <strong>cap</strong>, and the build stops before it would spend more.
        It is charged to your credit like any other request, and the teacher sees only the masked text.
      </p>

      <Callout kind="beta" title="Good to know">
        The masking step is a basic one and is meant to be replaced by a stronger one in a later security phase. The data-use note you accept is the authority on how the copies may be used; this page explains how the system behaves.
      </Callout>
    </>
  );
}
