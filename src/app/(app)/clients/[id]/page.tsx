import { ClientDetail } from "@/components/clients/client-detail";

export default async function ClientDetailPage(
  props: {
    params: Promise<{ id: string }>;
  }
) {
  const params = await props.params;
  return <ClientDetail clientId={params.id} />;
}
