"""Sends 80 different IT help desk questions to gpt-6-sol through YOUR gateway, so they are collected as training data
(masked copies of each question and answer). Same setup as collect_training_data.py:

  1. scripts/dev-real.sh                       # the gateway on :8086 talks to your real Azure resource (not the mock!)
  2. Dashboard: your project -> Settings -> Training data -> collection ON (wait about a minute)
  3. Dashboard -> API keys -> a key for THAT project:   export GATEWAY_KEY=<the key>
  4. python3 tests/real/collect_it_desk_data.py

One task (an IT help desk) with the same system prompt on every request makes a clean training set.
IMPORTANT: the shop questions from collect_training_data.py are a different task. If you want a pure IT desk dataset, delete those samples
first (Training data -> Delete all samples) or build with a time range that starts after them. 80 examples is still below the 100 most base
models ask for: lower the minimum in the operator app for a test model, or collect more.

Cost: 80 short requests, about one minute and a half at the default pause. Optional: GATEWAY_URL, MODEL (default gpt-6-sol), PAUSE (seconds, default 0.5).
Standard library only. Stops early if the gateway answers with the mock ("Mock reply to") so you do not collect fake answers.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

URL = os.environ.get("GATEWAY_URL", "http://localhost:8086").rstrip("/")
KEY = os.environ.get("GATEWAY_KEY", "")
MODEL = os.environ.get("MODEL", "gpt-6-sol")
PAUSE = float(os.environ.get("PAUSE", "0.5"))

SYSTEM = ("You are the IT help desk assistant of a mid-sized company. Give clear, numbered or short step-by-step help in at most six sentences. "
          "Ask for the missing detail only if you truly need it. Never ask for a password. If the problem could be a security incident, say to report it to the security team.")

QUESTIONS = [
    # accounts and passwords
    "I forgot my password. How do I reset it?",
    "My account is locked after too many wrong attempts. What now?",
    "How often do I have to change my password, and what are the rules for a new one?",
    "I get 'your password has expired' when I log in on my laptop but the web login works. Why?",
    "How do I set up multi-factor authentication on my new phone?",
    "I lost the phone I use for my authenticator app. How do I get back into my account?",
    "Can I use the same password for my work account and my personal email?",
    "How do I request access to the finance shared folder?",
    "My colleague left the company. How do I take over her mailbox and files?",
    "I keep getting asked to sign in again every hour. Is that normal?",
    # email and calendar
    "My mailbox is full and I cannot send email. How do I free up space?",
    "How do I add a shared mailbox to my Outlook?",
    "My calendar invites show the wrong time zone. How do I fix it?",
    "How can I set an out-of-office reply for next week?",
    "An email I sent bounced back with 'recipient not found'. What does that mean?",
    "How do I recall an email I sent to the wrong person?",
    "Please forward all my mail to maria.lopez@example.com while I am on leave, my extension is 4417.",
    "I am not receiving emails from one customer. Could they be going to spam?",
    # network, wifi and vpn
    "I cannot connect to the office wifi. It says 'authentication failed'.",
    "How do I install and connect to the company VPN from home?",
    "The VPN connects but I cannot reach any internal websites. What should I check?",
    "My internet is very slow only on video calls. How can I find the cause?",
    "How do I connect a guest to the visitor wifi and how long does the code last?",
    "My laptop says 'no internet' but my phone works on the same wifi. What can I try?",
    "Can I use a public hotspot at the airport for work?",
    "I can open some websites but not our internal wiki. Is it down?",
    # laptops and hardware
    "My laptop will not turn on. The charging light does not come on either.",
    "My laptop fan is very loud and it is hot. What should I do?",
    "The screen flickers when I plug in my external monitor. Any ideas?",
    "My keyboard has stopped typing some letters. How do I report it for repair?",
    "How do I request a new laptop and how long does it usually take?",
    "My laptop battery drains in an hour. Is the battery broken?",
    "My second monitor is not detected after the last update. How do I fix this?",
    "How do I return old equipment when I get a new laptop?",
    "My webcam shows a black picture in Teams. What should I check first?",
    "I spilled coffee on my laptop and it is still on. What do I do right now?",
    # software and updates
    "How do I install software that is not in the company app store?",
    "I need a licence for a design tool. Who approves it?",
    "A program keeps crashing when I open a large spreadsheet. What can I do?",
    "My laptop restarts for updates at bad times. Can I delay them?",
    "How do I uninstall an app I no longer need?",
    "Excel says the file is locked for editing by another user, but nobody has it open.",
    "How do I get the latest version of our company chat app?",
    "My browser is full of pop-ups since yesterday. Is my laptop infected?",
    "How do I clear the cache in my browser, and will I lose my saved passwords?",
    "Which browsers are supported for our internal tools?",
    # printers and meeting rooms
    "How do I add the third floor printer to my laptop?",
    "The printer says 'toner low' but the pages look fine. Who changes the toner?",
    "My print job is stuck in the queue and nothing prints. How do I clear it?",
    "I need to scan a document to my email. How does the scanner work?",
    "The projector in meeting room B does not show my screen. What should I try?",
    "How do I book a meeting room with video conferencing for 12 people?",
    # security
    "I received an email asking me to confirm my bank details. It looks like it comes from our CEO. Is it real?",
    "I clicked a link in a suspicious email and entered my password. What should I do now?",
    "How do I report a phishing email?",
    "Is it allowed to store work files on my personal cloud storage?",
    "I found a USB stick in the parking lot. Can I plug it in to see whose it is?",
    "How do I encrypt a file before I send it to a customer?",
    "My laptop was stolen from my car. Who do I tell and what happens next?",
    "Somebody called saying they are from IT and asked for my login code. Should I give it?",
    # onboarding, offboarding and access
    "I am a new starter. What do I need to set up on my first day?",
    "How do I get a company phone and a SIM card?",
    "My manager asked me to request admin rights on my laptop. How does that work?",
    "How do I change my name and display photo in the company directory?",
    "When I leave the company, what happens to my files and my laptop?",
    "A contractor needs temporary access for two weeks. How do I arrange it?",
    # mobile and remote work
    "How do I set up my work email on my personal phone safely?",
    "My work phone will not sync email after I changed my password. What do I do?",
    "Can I work from another country for a month, and does the VPN allow it?",
    "How do I share my screen in a video call without showing my notifications?",
    "My headset works on my phone but not on my laptop. Any quick fixes?",
    "How do I back up photos and files from my work phone before a repair?",
    # cloud and collaboration
    "I deleted a file from the shared drive by mistake. Can it be restored?",
    "How do I share a document with someone outside the company safely?",
    "Two people edited the same file and now there are two versions. How do I merge them?",
    "How do I get access to the team chat channel for the project?",
    "The shared drive is not showing up on my laptop after a restart. What do I do?",
    "How much storage do I get in my cloud drive, and how do I ask for more?",
    "How do I find who has access to a folder I own?",
    "My video call keeps dropping the audio after ten minutes. What can I try?",
]


def ask(question):
    body = {"model": MODEL, "max_completion_tokens": 600,
            "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": question}]}
    for attempt in range(3):  # a rate limit (429) or a busy upstream (503) is retried after a short wait
        req = urllib.request.Request(URL + "/v1/chat/completions", data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "Authorization": f"Bearer {KEY}"})
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                j = json.loads(r.read())
                return r.status, (j["choices"][0]["message"]["content"] or "").strip(), r.headers.get("x-gateway-warning", "")
        except urllib.error.HTTPError as e:
            if e.code in (429, 503) and attempt < 2:
                time.sleep(3 * (attempt + 1))
                continue
            return e.code, e.read().decode("utf-8", "replace")[:200], ""
        except Exception as e:  # network trouble: report it, keep going
            return 0, f"{type(e).__name__}: {e}", ""
    return 0, "gave up", ""


if __name__ == "__main__":
    assert len(QUESTIONS) == 80 and len(set(QUESTIONS)) == 80, "the list must hold 80 different questions"
    if not KEY:
        sys.exit("Set GATEWAY_KEY first (dashboard -> API keys, for the project where collection is ON).")
    ok = failed = 0
    for i, q in enumerate(QUESTIONS, 1):
        status, answer, warn = ask(q)
        if answer.startswith("Mock reply to"):
            sys.exit(f"\nSTOP at question {i}: the gateway answered with the MOCK. Run scripts/dev-real.sh first (and do not run dev-up.sh after it). "
                     f"{ok} real answers were already collected: delete them on the Training data page if they are mock echoes.")
        good = status == 200 and answer != ""
        ok += good
        failed += not good
        print(f"{i:2}/80 [{'ok' if good else 'FAILED'} {status}] {q[:70]}\n      -> {answer[:100]!r}" + (f"  (warning: {warn})" if warn else ""))
        time.sleep(PAUSE)
    print(f"\n{ok} of 80 answered, {failed} failed. " + ("Open http://localhost:3000/training to see the samples." if ok else "Nothing was collected."))
    sys.exit(0 if failed == 0 else 1)
