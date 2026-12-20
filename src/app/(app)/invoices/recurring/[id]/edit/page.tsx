import { RecurringForm } from "@/components/invoices/recurring-form";

export default async function EditRecurringSchedulePage(
  props: {
    params: Promise<{ id: string }>;
  }
) {
  const params = await props.params;
  return <RecurringForm scheduleId={params.id} />;
}
