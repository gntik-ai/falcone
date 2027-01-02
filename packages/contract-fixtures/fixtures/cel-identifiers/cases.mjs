// Expand every upstream entry for both Node and console regression tests.
export function identifierCases(fixture) {
  return [
    ...fixture.acceptedNames.map(name => [`nodes.${name}.output.text`, true, name]),
    ...fixture.refusedNames.map(name => [`nodes.${name}.output.text`, false, name]),
    ...fixture.acceptedExpressions.map(({ source }) => [source, true]),
    ...fixture.refusedExpressions.map(source => [source, false]),
  ];
}
