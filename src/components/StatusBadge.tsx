import { STATUS_CLASS, STATUS_LABEL } from "@/lib/status";
import { cn } from "@/lib/utils";

export function StatusBadge({ status, className }: { status: string; className?: string }) {
  return (
    <span className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium", STATUS_CLASS[status] ?? "bg-muted", className)}>
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}
