import { OperatorNav } from "@/components/operator-nav";
import { requireOperator } from "@/lib/operator";

export default async function ConsoleLayout({ children }: { children: React.ReactNode }) {
  const { email } = await requireOperator();
  return (
    <div className="min-h-screen">
      <OperatorNav email={email} />
      {/* a plain block, not a flex column: the views bring their own width limit, and a flex item would grow to the width of a wide table */}
      <main id="main" className="w-full px-4 py-6 sm:px-6">{children}</main>
    </div>
  );
}
