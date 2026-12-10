export type PrCommand = 'review' | 'fix';

export interface PrCommandDelivery {
  repoId: string;
  prNumber: number;
  commentId: string;
  body: string;
  authorLogin: string;
  authorIsBot: boolean;
}

export interface AcceptedPrCommand {
  delivery: PrCommandDelivery;
  command: PrCommand;
  commandId: string;
}

export const PR_COMMAND_FIRST_LINE_MAX = 200;

/** Parse only an exact command on the first nonblank comment line. */
export function parsePrCommand(body: string): PrCommand | null {
  const line = body.split(/\r?\n/).find((candidate) => candidate.trim() !== '')?.trim();
  if (line === undefined || line.length > PR_COMMAND_FIRST_LINE_MAX) return null;
  const match = /^\/koda +(?<command>review|fix)$/i.exec(line);
  if (match?.groups?.command === undefined) return null;
  return match.groups.command.toLowerCase() as PrCommand;
}
