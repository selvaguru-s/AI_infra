import { NewOrgForm } from "@/components/new-org-form";

// Outside the (app) group on purpose: a user with NO organization is sent here and must not hit the app shell.
export default function NewOrgPage() {
  return <NewOrgForm />;
}
