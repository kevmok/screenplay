// A vitest reporter for the rule in vitest.config.ts: a test file that launches Chromium or starts
// the CLI is named *.e2e.test.ts. `bun run test:ci`, which CI runs, has no browser, so a file that
// breaks the rule fails there with Playwright's "Executable doesn't exist ... playwright install",
// which sends you to install a browser. This names the rule instead.
//
// It reads only the errors the tests already failed with. Only a failure is ever reported.
const LAUNCHED_CHROMIUM =
  /Executable doesn't exist|browserType\.launch|Chromium executable not found|Failed to install Chromium|Could not start Chromium/;

export default class E2eRuleReporter {
  onTestRunEnd(testModules) {
    for (const testModule of testModules) {
      if (testModule.moduleId.endsWith(".e2e.test.ts")) continue;
      const errors = [
        ...testModule.errors(),
        ...[...testModule.children.allSuites()].flatMap((suite) => suite.errors()),
        ...[...testModule.children.allTests()].flatMap((test) => test.result().errors ?? []),
      ];
      if (!errors.some((error) => LAUNCHED_CHROMIUM.test(`${error.message}\n${error.stack ?? ""}`)))
        continue;
      const file = testModule.relativeModuleId;
      const message = `${file} launched Chromium, and \`bun run test:ci\` (what CI runs) has no browser. A test file that launches Chromium or starts the CLI is named *.e2e.test.ts and runs only on your machine, in \`bun run validate\`: rename it, or keep the browser out of it. See docs/ci.md.`;
      if (process.env.GITHUB_ACTIONS === "true")
        console.log(`::error file=${file},title=Name it *.e2e.test.ts::${message}`);
      else console.error(`\n${message}`);
    }
  }
}
