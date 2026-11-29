import { MfaView } from "@/components/mfa-view";

// Phase 4 P3a: two-factor login. Outside the app shell on purpose: the shell's data is hidden by the database until this
// session is 2FA-verified when an organization requires it. getContext (lib/data.ts) sends people here.
export default async function MfaPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  return <MfaView wantSetup={sp.setup === "1"} />;
}
