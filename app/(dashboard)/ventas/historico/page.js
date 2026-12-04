import { requirePageAnyPermission } from "@/lib/auth/guard";
import SalesHistoryClient from "./SalesHistoryClient";

export const metadata = { title: "Histórico de ventas" };

export default async function SalesHistoryPage() {
  await requirePageAnyPermission(["sales.view_history"]);
  return <SalesHistoryClient canLink />;
}
