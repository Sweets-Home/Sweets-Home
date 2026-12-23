# Plan 05 · Founder checks

**Pending human observations.** The [combined rehearsal](combined/REPORT.md) used a temporary build of the proposed fixes. No founder or device pass is inferred from it. Test the specific sandbox build identified by Atlas. If it changes, keep the old observations separate.

## Before opening the app

- Ask Atlas to identify the build, the synthetic pilot and the available fixtures. Confirm the sandbox banner, fake payments and the expected build on every client. Use the provided test personas only. Stop and mark the row **BLOCKED** if a screen asks for a real account, card, bank detail, personal contact, production access or an unavailable fixture.
- On the PC and Samsung, check that both show the same synthetic store and order. A phone's `localhost` refers to that phone. Use only the prepared test connection. Keep the existing installation and data. Save any initial accessibility and zoom settings so they can be restored.
- Ahmed in Finland can use an approved, reachable test environment or his own prepared isolated copy of the same build. Abdulrahman's local address cannot open that build remotely. Do not expose a development server publicly, forward a port or send a session, invite or QR. Without independent access Ahmed can still review the sanitized [English and Arabic panels](web/) for wording. Mark that as **copy review only**. Record remote interaction as **BLOCKED**.
- Ask for one unreviewed completed buyer order within the review window, a second for interruption testing, an existing buyer, a verified new-buyer fixture, a maker statement with a later correction, an empty store history and the exact recommendation boundary. Use separate orders for each tester. A different backend or a different fixture cannot prove cross-device continuity.

## Abdulrahman · PC and Samsung

| ID | Do this | Expected observation |
|---|---|---|
| F01 | On the PC choose Maker A. Open the statement and **Share my store**. Scan the on-screen code with the Samsung camera while the installed test app is closed. Repeat with it open. | The intended store appears both times. Check which app actually opened. A browser landing alone leaves installed-link delivery **BLOCKED**. The link material disappears from visible navigation after exchange. |
| F02 | On Samsung open **Weekly progress · Share my store**, tap **Share my store**, inspect the system share sheet, then cancel without picking a recipient. Return to the app. | The share sheet opens for the same store. Cancel returns safely. No message is sent. Record actual delivery to another app as untested unless a separate private test target is provided. |
| F03 | With the prepared new-buyer fixture open A's link then B's before signup. Use the synthetic signup flow. For the existing buyer open A's link and sign in. Repeat from ordinary store search. | The verified new buyer retains A. The existing buyer keeps the prior source. No buyer fee discount is promised. Atlas must independently verify the stored source and B's marketplace rate. Without a verified signup fixture, only the landing and navigation can be assessed. |
| F04 | As Buyer One open **My orders → completed order → Review this order**. Select five stars, submit once, close and reopen the app, then sign in as the same buyer. Open that order on the PC. | Both show one **Verified purchase** with five stars. Within 48 hours the review offers editing. No second submission is needed. Switching to another buyer reveals neither the draft nor private buyer details. |
| F05 | On the second order, have QA simulate a lost response in the isolated test connection. Submit once. Reopen as the same buyer, check the saved review, then try the same completed order on the PC. | Either the original review is visible or a status check is offered before retry. Only one review can survive. If the interruption cannot be controlled, mark recovery **BLOCKED** and do not manufacture a second request. |
| F06 | In the maker statement open the supplied $100 marketplace sale. Compare the original rate with the signed lines and their dates. Read the next payout status in both languages. | On the Basic fixture $16 commission becomes $14 then $15, with +$2 and −$1. On Premium it becomes $12 then $14, with +$4 and −$2. These leave $85 and $86 respectively before unrelated amounts. A scheduled batch never implies bank receipt. |
| F07 | Compare the stores with no history and with 20 eligible orders, 19 weighted points and 48 stars over 10 verified reviews. Switch English and Arabic. | Empty history shows insufficient history, never a measured 0%. The qualifying store shows **Recommended**, 95% success and 4.8/5. Ratings and fulfillment are clearly separate. |
| F08 | At 1200px desktop width set browser page zoom to 200%. Use Tab and Shift+Tab through the four operator links, language and account. Open the menu with Enter and return without choosing either action. Use the regular policy preview, then cancel. Repeat in Arabic. | Each focused control stays visible, unobscured and reachable without sideways scrolling. Read old and new counts, effective market and time. Do not publish a policy. Record both actual viewport and zoom. |
| F09 | On Samsung repeat F04, F06 and F07 at large text with TalkBack. Use a fresh order if submitting. Restore prior settings. | Stars have distinct labels and selected state. Success, errors and pending status are announced once. Text, signs, dates, percentages and the last actions remain readable and reachable. |

## Ahmed · Independent review from Finland

| ID | Do this | Expected observation |
|---|---|---|
| F10 | Review the English and Arabic copy independently. With approved access, repeat F04, F06, F07 and F08 on your prepared build. Keep the device's normal regional settings. | Arabic direction preserves amounts, debit signs, percentages and order of reading. The pilot's December dates refer to America/New_York, regardless of the tester's time zone. Report unclear wording with a short label and screen name. |
| F11 | If an installed iOS test build is available, repeat F01, F04 and F09 with VoiceOver and larger text. Record iOS separately. | Correct store and review survive actual installed navigation and restart. Focus order, control names, saved status and money signs remain understandable. Without an installed build, record **BLOCKED**. |
| F12 | With the same test backend and separate tester sessions, coordinate a two-client review of one fresh seller order. Each tester tries to rate it once as the supplied purchaser. Reopen that order in both sessions. | Only one rating persists. The other client shows the existing review or a status check. No second public review appears. With independent local databases, record **BLOCKED** for this shared-order check. |

## What to report

Use one line per language, build and device in the approved internal QA record. Example of the fields to fill in

```text
F__ | tester role | UTC time | build and fixture alias | device/OS/browser
language and direction | zoom/text size | assistive technology
action | expected | observed | PASS / FAIL / BLOCKED | issue or missing prerequisite
```

Use aliases such as `buyer-order-2`, never copied links, QR codes, raw order or session identifiers, credentials, private comments, real names from a device, personal notifications or account details. A short written observation is sufficient. If an image is necessary, retain only a sanitized panel free of private details. Restore settings and leave test data for QA. Record any unexpected charge or disclosure immediately and stop that flow. Provider reconciliation and approval of money or permission changes are separate decisions.
