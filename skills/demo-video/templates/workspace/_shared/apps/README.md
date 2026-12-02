# App notes

One note per app this workspace records, as `<app>.md`: what a video of that app needs. The `demo-video` skill's Ideate and Prep steps read them, and Prep writes them.

Each note holds, for its app:

- **Prep answers:** side effects, seeded data, whether a test run is needed, and whether the render gets a privacy check.
- **Access:** the URL, the sign-in site's name in `signin.sites` or "none", the login host, and what the saved page data holds.
- **Targets:** the selectors or roles of the elements takes click and wait for.
- **Behavior:** waits, dialogs, and anything that varies between runs.
- **Cleanup:** what a run leaves behind, and how to remove it.
- **Test runs:** each one's date and result.

Secrets go in by file and key name only. A note for an app the skill or an add-on already covers holds only what this workspace learned on top.
