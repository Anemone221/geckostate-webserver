// BlankCell.tsx
// A "—" for a value that couldn't be calculated, with a hover tooltip saying
// why (reasons come from lib/blankReasons.ts). The dotted underline and help
// cursor hint that there's an explanation to hover for.

export default function BlankCell({ reason, className = '' }: { reason: string; className?: string }) {
  return (
    <span
      title={reason}
      className={`text-gray-500 cursor-help border-b border-dotted border-gray-600 ${className}`}
    >
      —
    </span>
  );
}
