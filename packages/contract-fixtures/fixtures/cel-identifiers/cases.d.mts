export function identifierCases(fixture: {
  acceptedNames: string[];
  refusedNames: string[];
  acceptedExpressions: { source: string }[];
  refusedExpressions: string[];
}): [source: string, accepted: boolean, name?: string][];
