// Phase 5 (F1): the data-use note shown before training-data collection is switched on.
// TRAINING_TERMS_VERSION must equal public.training_terms_version() in the database: bump both together when the text changes.
export const TRAINING_TERMS_VERSION = 1;

export const TRAINING_TERMS_POINTS: string[] = [
  "After you switch this on, the gateway saves a copy of each successful chat request and its answer from this project. The copy is made in the background; it never slows or blocks your requests.",
  "Before anything is saved, a masking step replaces emails, phone numbers, card numbers, IP addresses, passwords, tokens and API keys with placeholders such as [EMAIL]. Masking is automatic and can miss things, so do not rely on it for secrets.",
  "The copies are used only to build training datasets for your organization. You choose if and when a dataset is used to train your own model.",
  "Turning this off stops new copies. Copies already saved stay until you delete them.",
  "Only owners and admins can switch this on or off. Each change is recorded with who made it and when.",
];
