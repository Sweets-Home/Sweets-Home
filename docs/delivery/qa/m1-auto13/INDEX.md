# Execution index

65 fixture attempts across 55 modes. 53 modes have a passing execution. These counts include bounded subcases and API-only probes. See [Results](RESULTS.md) for the scope and the unresolved checks.

| Evidence | Runner result | Last stage | Fresh database |
|---|---|---|---|
| [first/bank](first/bank.json) | PASS | paid | sah_test_1afb68b1430a |
| [first/cancel](first/cancel.json) | PASS | returned | sah_test_b67189653294 |
| [first/cutoff](first/cutoff.json) | BLOCKED | accept | sah_test_59c7e83fd1d5 |
| [first/late](first/late.json) | PASS | returned | sah_test_ee7d8e8d5ca7 |
| [first/queued](first/queued.json) | PASS | free | sah_test_654cfa7908b2 |
| [first/replace](first/replace.json) | PASS | paid | sah_test_9f59467fb731 |
| [first/uncertain](first/uncertain.json) | PASS | released | sah_test_faacf926dfc3 |
| [first/unknown](first/unknown.json) | PASS | resolved | sah_test_7cf8c149a7c5 |
| [first/window](first/window.json) | BLOCKED | release | sah_test_dfe7972dcc8f |
| [second/cash1500](second/cash1500.json) | PASS | staff | sah_test_77dc6dec4fbe |
| [second/cash1501](second/cash1501.json) | PASS | staff | sah_test_9ed076f5897d |
| [second/cash25000](second/cash25000.json) | PASS | staff | sah_test_aaacb851fd3a |
| [second/cash25001](second/cash25001.json) | PASS | staff | sah_test_c7a7d969d650 |
| [second/cash7500](second/cash7500.json) | PASS | staff | sah_test_5a99e4b62dc4 |
| [second/cash7501](second/cash7501.json) | PASS | staff | sah_test_3a378f0bb147 |
| [second/cutoff](second/cutoff.json) | PASS | expired | sah_test_8243d6416d84 |
| [second/events](second/events.json) | PASS | staff | sah_test_b5092a3c37b6 |
| [second/fees](second/fees.json) | PASS | staff | sah_test_f395ed5178fc |
| [second/import](second/import.json) | PASS | staff | sah_test_92be2186a965 |
| [second/lock](second/lock.json) | PASS | staff | sah_test_37641b074bf9 |
| [second/reserve](second/reserve.json) | PASS | staff | sah_test_e93db6424699 |
| [second/window](second/window.json) | PASS | expired | sah_test_29396ce42945 |
| [third/admit](third/admit.json) | PASS | consent | sah_test_d21ff7178625 |
| [third/duplicate](third/duplicate.json) | PASS | cart | sah_test_81e33dd42d57 |
| [third/edit](third/edit.json) | BLOCKED | cart | sah_test_baf2a8d494b7 |
| [third/parallel](third/parallel.json) | BLOCKED | repeat | sah_test_1a71b700a86a |
| [third/reject](third/reject.json) | BLOCKED | resolve | sah_test_fb1fea351bbb |
| [fourth/edit](fourth/edit.json) | BLOCKED | cart | sah_test_33d1481657b0 |
| [fourth/keyboard](fourth/keyboard.json) | BLOCKED | /Order [a-f0-9]/i | sah_test_2b06c37800a1 |
| [fourth/parallel](fourth/parallel.json) | BLOCKED | repeat | sah_test_c5e3cceaea55 |
| [fourth/reject](fourth/reject.json) | PASS | resolve | sah_test_cdb14e1d63a6 |
| [fourth/restore](fourth/restore.json) | PASS | fence-0 | sah_test_1ed8f38039b8 |
| [fifth/edit](fifth/edit.json) | BLOCKED | edit | sah_test_5a558e565ca2 |
| [fifth/example](fifth/example.json) | PASS | staff | sah_test_82d81d2efb77 |
| [fifth/fee75](fifth/fee75.json) | PASS | staff | sah_test_7399667dc1eb |
| [fifth/keyboard](fifth/keyboard.json) | PASS | Confirm handoff | sah_test_88b8d09d931c |
| [fifth/owed](fifth/owed.json) | PASS | staff | sah_test_c129f4d5872f |
| [fifth/pending](fifth/pending.json) | PASS | sign | sah_test_6d4e68c58d38 |
| [fifth/prepared](fifth/prepared.json) | PASS | canceled | sah_test_d427b157e85e |
| [fifth/recover](fifth/recover.json) | PASS | recovered | sah_test_9976c2a1d233 |
| [fifth/repeat](fifth/repeat.json) | PASS | sign | sah_test_608002d3ef39 |
| [fifth/restricted](fifth/restricted.json) | PASS | staff | sah_test_20379781a34c |
| [fifth/reverse](fifth/reverse.json) | PASS | staff | sah_test_bef06f5245c1 |
| [fifth/sent](fifth/sent.json) | BLOCKED | canceled | sah_test_5e104a6cfbc0 |
| [fifth/settled](fifth/settled.json) | PASS | sign | sah_test_4bbf97daf0dc |
| [sixth/boundary](sixth/boundary.json) | BLOCKED | canceled | sah_test_97c52c2731f1 |
| [sixth/edit](sixth/edit.json) | BLOCKED | withhold | sah_test_0f208f048bfc |
| [sixth/expiry](sixth/expiry.json) | PASS | returned | sah_test_7ad8fbc054c6 |
| [sixth/locklate](sixth/locklate.json) | PASS | returned | sah_test_ae4b503fb95d |
| [sixth/race](sixth/race.json) | PASS | complete | sah_test_8b0850b8a6d5 |
| [sixth/sent](sixth/sent.json) | PASS | canceled | sah_test_440563b76b15 |
| [sixth/stored](sixth/stored.json) | PASS | canceled | sah_test_320166e6431d |
| [sixth/support](sixth/support.json) | PASS | complete | sah_test_f3426db16f27 |
| [sixth/undelivered](sixth/undelivered.json) | PASS | unknown | sah_test_7f1687c8d79c |
| [dates/december](dates/december.json) | PASS | import 2026-12-08 | sah_test_69a05f7de2f5 |
| [dates/fall](dates/fall.json) | PASS | import 2026-11-02 | sah_test_a260934e2b4e |
| [dates/spring](dates/spring.json) | PASS | import 2026-03-09 | sah_test_1b49ed6e502d |
| [seventh/allocate](seventh/allocate.json) | PASS | failed allocation | sah_test_5df98959369d |
| [seventh/boundary](seventh/boundary.json) | PASS | canceled | sah_test_3f2b5effa7a4 |
| [seventh/cent](seventh/cent.json) | PASS | staff | sah_test_a999808494d7 |
| [seventh/later](seventh/later.json) | PASS | staff | sah_test_19cd8212d011 |
| [seventh/lostrefund](seventh/lostrefund.json) | PASS | staff | sah_test_7367d6dd7697 |
| [seventh/resend](seventh/resend.json) | PASS | staff | sah_test_c1ecd1153eb1 |
| [seventh/same](seventh/same.json) | PASS | staff | sah_test_833cef7ec990 |
| [seventh/stray](seventh/stray.json) | PASS | staff | sah_test_99329c5800ce |
