import { cn } from "@/lib/utils";
import { ReactNode } from "react";

interface CardProps { children: ReactNode; className?: string; }

export function Card({ children, className }: CardProps) {
  return (
    <div className={cn("rounded-2xl border border-gray-200 bg-white shadow-sm", className)}>
      {children}
    </div>
  );
}

export function CardHeader({ children, className }: CardProps) {
  return <div className={cn("border-b border-gray-100 px-6 py-4", className)}>{children}</div>;
}

export function CardContent({ children, className }: CardProps) {
  return <div className={cn("px-6 py-5", className)}>{children}</div>;
}
