import { AppLayout } from "@/components/layout/AppLayout";
import PeptideDoseCalculator from "@/components/PeptideDoseCalculator";

/** /calculadora: aberta para qualquer visitante, sem login. */
export default function DoseCalculatorPage() {
  return (
    <AppLayout>
      <div className="w-full px-4 py-8 sm:py-12">
        <PeptideDoseCalculator />
      </div>
    </AppLayout>
  );
}
