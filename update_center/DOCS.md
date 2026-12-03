# Using Update Center

## First run

1. Add the repository with the **Add repository in My Home Assistant** button on the main README. In Home Assistant OS, you can also add the repository URL from **Settings → Apps → Install app → Repositories**.
2. Select **Update Center → Install → Start → Open Web UI**. Use a Home Assistant administrator account. **Show in sidebar** is optional.
3. Review the **Update queue** and **Needs attention**. When you're ready to install, choose **Run updates**, review the plan, and confirm. Updates run one at a time. Scheduled installs are off on a new installation.

## Settings and options

| Option | What it does |
| --- | --- |
| Scheduled updates, days, start time, time zone | Start one run on each selected day at or after the chosen time. Use the detected time zone or enter an IANA name such as `America/Los_Angeles`. |
| Priority and categories | Choose which update categories are eligible and which run first. Items within a category are sorted by name. |
| Restart Home Assistant after every update | On by default. Turn it off to restart only when required. Core and OS updates still use their own restart. |
| Back up before updates and backup destination | Verify a backup before installing. Use the Supervisor default, local storage, or a configured backup mount. An unsuccessful backup pauses the queue. Core and each app get their own backup; the other items in a run share one. When a run finishes, Update Center deletes the backups it made earlier and no longer needs: for Core and each app it keeps them back to the last successful update, and it keeps the newest shared one. Core-only locations such as Home Assistant Cloud and Google Drive cannot be selected here. |
| Notification action and target | Use the Home Assistant notification bell or a supported notification action. For **Send a notification message**, pick one entity. Save, then choose **Test saved notification**. |
| Exclude individual items | Enter one update ID per line to leave those items out of the plan. |
| Offer diagnostic logs | Off by default. Enables a separate, optional diagnostic excerpt for each issue report. |

For community integration updates, first accept the notice under **Settings → Marketplace** in Home Assistant, then use **Enable Marketplace updates** in Update Center. That enables discovery and installation of Marketplace-managed updates; it is separate from installing Update Center through **Apps**. **Remove installer** in the same place deletes that automation again. Uninstalling Update Center does not delete it, so remove the installer first.

## When an update pauses

Open **Needs attention** or **Review** beside the item. Fix the underlying problem, then use **Retry**, or **Skip** the item and **Resume** the remaining queue. Check the **Now updating** and **Up next** indicators before restarting or changing anything yourself. **Activity & recovery** lists completed operations and supported reverts. A restore can discard changes since the backup, and some providers do not offer a previous version.

## Report a problem from the app

1. Choose **Report an issue** in the sidebar, or **Report issue** on a failed operation.
2. Enter a short title, what you expected, what happened, and steps to reproduce. For installation problems, include your Home Assistant OS/Core versions and whether you're on x86-64 or ARM64. Do not include passwords, tokens, addresses, or raw logs.
3. Read the preview. Diagnostics are off by default. If you enabled the option, you can include a short, sanitized excerpt for this report.
4. Choose **Open GitHub draft**, review it on GitHub, then submit it there. If the report is too long to prefill, use **Copy report** and paste it into the blank issue the app opens. Opening the draft sends the preview to GitHub; it does not post the issue.

If the app won't start, use [GitHub Issues](https://github.com/Zataralee/home-assistant-update-center/issues) directly. Once the repository is public, submitted issues will be public.

## Screenshots

These screenshots use the app's demo mode, not a live Home Assistant installation.

- [Update queue](../docs/screenshots/update-queue.png)
- [Schedule and rules](../docs/screenshots/schedule-and-rules.png)
- [Report an issue](../docs/screenshots/report-an-issue.png)
