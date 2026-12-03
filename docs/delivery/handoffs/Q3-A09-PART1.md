# Q3-A09-PART1 · Last-tray backend pressure and money evidence

## Done

Collected supplemental evidence for the A09 Part 1 requirements in `docs/delivery/qa/expectations.md`. Three fresh, owner-marked PostgreSQL fixtures each had one Brownie tray. Each ran 100 independently authenticated buyer checkouts behind one barrier using the existing API handlers, checkout worker, inventory, ledger and fake provider. The runs produced one held order, 99 final `insufficient_stock` outcomes, one verified USD 21.20 capture (2,120 minor units), one committed tray and one USD 16.80 pending maker payable (1,680 minor units) apiece. Every losing checkout had zero attempts, zero captured amount and zero payable. The three databases were removed through the owner-verified lifecycle helper.

The tested main was `222069895423872487d4d4575545b2490a95be85`, tree `01d5083b9c30180a1ef8951bb24892c2e1e6956e`. The local runtime snapshot `84db1ab510b951781fa3200e3c9f4f4d09e52ac1` matched every one of its 388 checked-out blobs to the canonical 502-blob manifest. The other 114 entries were documentation and plan evidence. Rebuilding the manifest's tree yielded the exact canonical tree. The environment used Node `24.22.3`, `tsx 4.23.15`, PostgreSQL `16.16` and PostGIS `3.7.0`, with 13 applied migrations on each fresh database. The app pool maximum was 10 and the existing admission concurrency was 4. Two independent PostgreSQL connections held and observed the controlled stock-row lock. `track_commit_timestamp=on` on the isolated PostgreSQL cluster exposed physical commit timestamps.

At fixture preparation, all 100 buyers per run had different signed sessions, returned offers and intent IDs. They had separately registered fake payment methods tied to 100 distinct fake provider customer references and 100 distinct fake setup IDs. The offers carried one common terms digest and one common basket digest. Before barrier release the database held 100 offers and zero checkout sessions, reservations and payment attempts. Each request used the card reference returned by its own successful setup. Across the three runs all 300 intent IDs were distinct.

The first preflight required 100 distinct raw card label values and stopped with **one** distinct label. The current `FakePaymentProvider.completePaymentSetup` emits the same raw `pm_fake_visa` label after separately checking the owning customer and setup. The three measured trials verified 100 distinct **buyer-scoped payment method records** per fixture and preserved that one-label observation. A requirement for 100 globally unique raw card labels remains unmet by this fixture. The trials used the existing fake provider and its real checkout payment binding throughout.

## Tests run (commands and results)

From the verified checkout root, put the two scripts in Appendix C in an outside-repository scratch directory. Install the existing root dependencies with `npm ci` when they are absent. Point `PG_BUNDLE` to the local PostgreSQL 16/PostGIS bundle and run the shell driver in the same session as the database server.

```sh
PG_BUNDLE=/path/to/pg16 A09_EVIDENCE_DIR=/path/to/a09-scratch \
  bash /path/to/a09-scratch/run-a09-part1.sh
```

- The initial raw-label assertion failed before checkout issuance. A separate instrumentation attempt reached the winning ledger and exposed PostgreSQL's string result for `SUM(bigint)`. The measured driver casts the aggregate back to `bigint` so the existing pool parser compares the observed balanced zero as a number. Neither preliminary attempt counts toward the three completed trials.
- The measured command exited `0`. It emitted three trial records, verified every trial database was absent after its owner-checked drop, and printed `Remaining owned trial database rows in isolated cluster: 0`. The PostgreSQL process reported `server stopped`. The command created a dedicated cluster and used no automatic sweep.
- Each trial used the exact returned intent location for every initial reply and read every intent again as its owning buyer after admission and after the winner's payment. All 300 initial replies were already terminal. Admission settling and the normal fenced backstop drained before final classification.
- The winner was invisible to Maker A before release. The maker read the released order as `maker_pending`, accepted with HTTP `202`, then a signed fake `charge.updated` event returned HTTP `200`. The verified processor object on the balanced capture journal matched the original payment attempt. The Maker A statement returned the same order with `payableMinor=1680`, `payableStatus=pending` and `eligibleAt=null`. No handoff was performed.
- Sampled stock and final SQL checks found zero invalid rows. The actual `stock_items` catalog contained the three validated checks `on_hand >= 0`, `held >= 0` and `held <= on_hand`. The maker stock audit had exactly `batch_add × 1` and `sale_commit × 1` for the tray, with the sale reason `verified payment`.
- The recorded three-trial JSONL had SHA-256 `9e1314022ff90ead0ce27da3b33709d117de3064978ad82fc5869b3ea2ffc844`. The full outcome and pressure records are transcribed below. `git diff --cached --check` passed for this handoff.

### Observed runs

| Trial and owned run ID | Initial HTTP 201 / 202 / 409 | Held / insufficient stock | Winner | Stock seed → hold → final | Capture / payable minor units |
| --- | --- | --- | --- | --- | --- |
| 1 · `b160c21c843a` | 1 / 0 / 99 | 1 / 99 | B006 | 1 / 0 / 1 → 1 / 1 / 0 → 0 / 0 / 0 | 2120 / 1680 |
| 2 · `b854063d6ade` | 1 / 0 / 99 | 1 / 99 | B006 | 1 / 0 / 1 → 1 / 1 / 0 → 0 / 0 / 0 | 2120 / 1680 |
| 3 · `959e6dfca096` | 1 / 0 / 99 | 1 / 99 | B005 | 1 / 0 / 1 → 1 / 1 / 0 → 0 / 0 / 0 | 2120 / 1680 |

| Trial | Barrier wall UTC | Max in-flight API requests | Issue span ms | Last reply ms | App pool wait high-water | Stock lock waiters high-water | Held lock ms | Samples |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `2026-12-03T03:25:44.819Z` | 100 | 0.653 | 841.543 | 90 | 4 | 451.341 | 51 |
| 2 | `2026-12-03T03:25:47.617Z` | 100 | 0.251 | 983.683 | 90 | 4 | 450.809 | 58 |
| 3 | `2026-12-03T03:25:50.661Z` | 100 | 0.056 | 809.625 | 90 | 4 | 450.715 | 51 |

The issuance and reply offsets use a monotonic clock relative to each barrier. In-flight counts measure injected HTTP requests awaiting a reply. The app reached 10 pool connections, with a high-water queue of 90. PostgreSQL samples saw 4 lock-waiting stock admissions and 1 direct waiter on the controlled blocker in every trial. The lock was released after about 451 ms under the existing 10,000 ms admission lock-timeout policy. The maximum observed active application connections were 6, 5 and 6 respectively. The sampler also read on-hand and held values in the same PostgreSQL snapshots.

Business time began at `2026-12-07T20:00:00.000Z`, corresponding to 15:00 EST in `America/New_York`. The committed virtual order and reservation holds were both at that instant in each trial. The stored buffer end and recorded release event were at virtual 15:05 EST. The response deadline was at virtual 15:35 EST. Capture, payable creation and sale commit were at virtual 15:05 EST. The PostgreSQL commits below are wall-clock events separate from these sandbox business times.

| Trial | Winner hold/reservation commit UTC | Maker release commit UTC | Seller order | Capture journal | Actual pending payable |
| --- | --- | --- | --- | --- | --- |
| 1 | `2026-12-03T03:25:45.284Z` | `2026-12-03T03:25:46.070Z` | `10090884-08c5-4149-8bcd-35e8c73b6004` | `0c579d2a-7a29-49cd-97dc-98476cb11674` | `3b478ab8-7153-4a55-a019-b8994d431440` |
| 2 | `2026-12-03T03:25:48.084Z` | `2026-12-03T03:25:49.026Z` | `a2f9f41e-b87c-4158-9ed3-9f714c0aea94` | `c94569e0-e69d-4f4d-ad9c-d886638f6f6a` | `fb89eaff-da6b-4f43-87b8-55953c3cabba` |
| 3 | `2026-12-03T03:25:51.123Z` | `2026-12-03T03:25:51.832Z` | `547f00d3-e929-42b0-8fbc-99b89251c0c6` | `16de7696-fa0e-490b-bc14-1abc04c4f7cb` | `a04e24b2-36e5-40a4-a4c1-7e1a34f91ab0` |

## Contract

The driver exercised authenticated `POST /v1/payment-methods/setup`, `POST /v1/payment-methods/complete`, `POST /v1/checkout/preview`, `POST /v1/checkouts`, `GET /v1/checkout-intents/:intent`, `GET /v1/orders/:order`, `POST /v1/orders/:order/accept`, `POST /v1/provider-events/fake`, `GET /v1/maker/statement` and `GET /v1/listings/:listing/stock`. A winning checkout followed HTTP `201` and `held` through maker release/acceptance to `confirmed` and `succeeded`. Each losing checkout initially returned HTTP `409` with `insufficient_stock` and remained a complete `insufficient_stock` intent with no order or money movement.

## Requests to other lanes

- Atlas and independent QA, review or rerun this supporting evidence against the exact current PR head and base. Reconcile the buyer-scoped payment identity evidence with the A09 fixture wording when reviewing the acceptance record.
- The owner of the A09 evidence register can incorporate accepted evidence through the separately scoped QA process. The assigned handoff leaves the register with its current owner.

## Known gaps

The trials use synthetic buyers and the real API/worker paths through an in-process Fastify transport, with the fake provider. One shared raw fake card label remains the fixture limit. This handoff supplies supplemental Part 1 backend evidence. Formal A09 acceptance, physical device records, bilingual accessibility, and Stripe proof require their separately recorded evidence.

## Next ticket can start (yes or no, and why)

Yes, independent evidence review can start after publication. The acceptance owner retains authority for the overall A09 verdict.

## Appendix A · All 300 checkout outcomes

`issue_ms` and `reply_ms` are measured from the trial barrier. `decided_virtual_utc` comes from the persisted checkout child. An empty `order_id` means the settled intent had no seller order. Charges and payables are in USD minor units.

CSV SHA-256 `75516a0d0942ed6ba513252083322f7e184679cd4490e9192cfd1b1846f24582`

```csv
trial,buyer_alias,intent_id,initial_http,initial_state,initial_rejection,issue_ms,reply_ms,settled_outcome,decided_virtual_utc,order_id,charged_minor,payable_minor
1,B001,e396ea0b-8d24-4b9a-8aa1-4d6df602a119,409,complete,insufficient_stock,0.343,791.579,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B002,af05f7fc-57e0-45a1-b613-6fb19434cb33,409,complete,insufficient_stock,0.376,798.214,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B003,a3ffeb44-6307-4128-9099-502aaa0fa5cd,409,complete,insufficient_stock,0.381,799.826,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B004,399cc014-c376-43c3-8d8b-e36aac9bd6a8,409,complete,insufficient_stock,0.405,795.977,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B005,dc9ee13f-4641-467e-ab50-621909b23587,409,complete,insufficient_stock,0.408,793.594,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B006,c6bad16d-c13f-4156-8313-78ab39207881,201,complete,,0.411,788.969,held_then_confirmed,2026-12-07T20:00:00.000Z,10090884-08c5-4149-8bcd-35e8c73b6004,2120,1680
1,B007,e7ab1cee-7305-4d29-bc82-5ba2eafea34e,409,complete,insufficient_stock,0.416,795.525,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B008,338e5b2f-7166-4a6e-a0e5-0c6d0eb3f911,409,complete,insufficient_stock,0.437,802.149,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B009,17b7ad76-d7e8-46f3-9cb5-a86ad4f7bdd5,409,complete,insufficient_stock,0.44,791.026,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B010,77cfa95f-642f-4ebf-a0e4-ac86be31283c,409,complete,insufficient_stock,0.454,797.965,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B011,4383f651-7d72-4646-8829-3a4abc920345,409,complete,insufficient_stock,0.469,794.444,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B012,b1ec4814-65de-428c-98cc-e3d759d41e33,409,complete,insufficient_stock,0.472,793.159,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B013,ce61cde3-06b5-40da-9274-739024e2feda,409,complete,insufficient_stock,0.474,796.313,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B014,f6fc6423-46bb-4027-b0c3-488d1266fa2d,409,complete,insufficient_stock,0.477,797.536,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B015,27f7b603-5605-4206-831a-414ee929660f,409,complete,insufficient_stock,0.492,800.526,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B016,ca8cc12d-73d1-4b60-90ed-3dd86eb17127,409,complete,insufficient_stock,0.495,800.613,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B017,cf20946f-7ced-40ae-93d0-775580230a6c,409,complete,insufficient_stock,0.497,802.758,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B018,4666c8fc-60ff-41c0-92c1-e62b5b634a32,409,complete,insufficient_stock,0.5,806.117,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B019,8a077482-4e62-4454-88e2-09ca7414ecad,409,complete,insufficient_stock,0.513,804.069,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B020,acab1d25-3993-4ee7-8ff4-6b11fa19a258,409,complete,insufficient_stock,0.516,804.684,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B021,e35fa292-b780-47db-b938-75808623c3de,409,complete,insufficient_stock,0.518,803.067,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B022,8abf8d18-85ed-429e-b9be-99085b47ccc5,409,complete,insufficient_stock,0.521,805.237,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B023,e2dfd7b5-15ee-449c-84b6-b182044aaf98,409,complete,insufficient_stock,0.535,807.93,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B024,93039fa0-2e12-46a9-a8df-f029307a9a05,409,complete,insufficient_stock,0.538,806.666,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B025,7ff7c228-997c-46dd-a223-ef74de79b1cd,409,complete,insufficient_stock,0.541,806.577,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B026,5340ddc5-6324-4861-b06b-c90d8e648681,409,complete,insufficient_stock,0.543,805.82,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B027,3fedb0bf-0c89-4738-aeea-c847ff770a9f,409,complete,insufficient_stock,0.557,808,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B028,1b08826b-02bc-4026-9e17-3f72f26ffaec,409,complete,insufficient_stock,0.56,808.298,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B029,b3a9a481-5274-4ff3-ad30-cb7eafcde5d9,409,complete,insufficient_stock,0.562,809.998,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B030,ff93e12c-d6c3-4e6a-a7e4-57aa22ce310b,409,complete,insufficient_stock,0.577,810.652,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B031,b3271739-ed4b-4397-a956-b04e13dc48bc,409,complete,insufficient_stock,0.579,807.849,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B032,a33afc2d-3294-4e80-a0e7-26bb5edc760b,409,complete,insufficient_stock,0.582,809.425,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B033,a4767b6c-a39c-4366-b263-09fea034ed10,409,complete,insufficient_stock,0.585,810.127,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B034,4b0ded07-6002-44f6-9f77-7990428be8d9,409,complete,insufficient_stock,0.597,811.614,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B035,975b6ef9-f704-4284-88c4-8b40b6498e88,409,complete,insufficient_stock,0.6,811.956,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B036,6a7a678f-9de6-4488-8343-0c7697438725,409,complete,insufficient_stock,0.603,812.043,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B037,1a4ca88a-2355-43e1-88e9-96755558e128,409,complete,insufficient_stock,0.605,810.209,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B038,6182fa56-75a0-426e-8981-9ba35c3f5a8f,409,complete,insufficient_stock,0.62,814.034,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B039,c8a5e000-37ee-4e55-9ce9-2eec25b5cc56,409,complete,insufficient_stock,0.623,815.729,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B040,8485ef22-5bfb-4457-9db8-058e29b84066,409,complete,insufficient_stock,0.626,812.919,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B041,3e55b990-976b-4cc0-b75f-63b7ed8215f8,409,complete,insufficient_stock,0.628,812.464,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B042,924244d4-31cc-4636-bd62-314d0a6dcb3a,409,complete,insufficient_stock,0.642,816.069,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B043,22685c9a-055a-4de2-a777-060b14d5da8d,409,complete,insufficient_stock,0.644,815.259,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B044,a6517cb1-0b79-4436-a3bd-468dfd0f69d1,409,complete,insufficient_stock,0.647,813.6,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B045,b55f39b8-3549-400b-a79e-4700b93056f4,409,complete,insufficient_stock,0.649,815.378,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B046,d4072306-06e8-4610-9ffc-16646db70f47,409,complete,insufficient_stock,0.668,814.61,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B047,cd06b4a7-378d-4ee1-b8fa-3465d674f30f,409,complete,insufficient_stock,0.67,816.594,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B048,dd4910b1-f02e-4055-b4a1-2c616912ea73,409,complete,insufficient_stock,0.673,818.255,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B049,68e1639c-a9ec-47ee-9a78-b87c684ad6f4,409,complete,insufficient_stock,0.675,820.147,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B050,6713cfb6-dc67-471b-a16f-11d9f1057c2a,409,complete,insufficient_stock,0.688,820.847,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B051,75d88a17-cdb5-456f-823f-388c68d6bf94,409,complete,insufficient_stock,0.69,819.944,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B052,54c10a0b-2e48-47ce-94a5-6ac3975337cd,409,complete,insufficient_stock,0.693,817.579,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B053,04fa2021-7809-494f-8f03-ebdf199b5a95,409,complete,insufficient_stock,0.708,818.706,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B054,297e15f5-37a4-4c39-b9c2-9ed112e25ae6,409,complete,insufficient_stock,0.711,819.456,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B055,50737a8c-213c-4c2a-8ef7-27656f112ed9,409,complete,insufficient_stock,0.713,820.297,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B056,1d0e9417-2bf2-4b6d-8a3c-d96637f83a7f,409,complete,insufficient_stock,0.715,820.53,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B057,0701014a-b921-4e55-920f-4c5dc1bad33e,409,complete,insufficient_stock,0.728,818.151,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B058,bbbe8caf-21c9-4675-983e-a417aae90c65,409,complete,insufficient_stock,0.731,828.455,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B059,95b5cc65-4856-4dd2-b25a-e69e3c9bfcad,409,complete,insufficient_stock,0.733,827.297,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B060,36e44c29-fc60-4316-b26f-a20464f31c59,409,complete,insufficient_stock,0.736,821.083,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B061,8e99d2de-d86a-4090-9c31-97aef2b938c5,409,complete,insufficient_stock,0.751,828.167,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B062,821ddb03-bb96-4e52-81a3-23ac04e5780e,409,complete,insufficient_stock,0.754,830.663,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B063,8d0beada-4f43-4074-95b8-2afefbb1cc42,409,complete,insufficient_stock,0.756,828.901,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B064,ecae6515-2c7b-4c49-9c22-a54577f84c79,409,complete,insufficient_stock,0.759,829.833,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B065,aa099ef9-0e77-430e-987d-c39a1d6a7cec,409,complete,insufficient_stock,0.773,828.653,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B066,279723a3-daab-47eb-905a-41dd294ad8e1,409,complete,insufficient_stock,0.776,830.208,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B067,9d061b79-3e7a-410a-9e09-ab10113739e8,409,complete,insufficient_stock,0.778,830.577,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B068,8b804e27-249b-40bc-861a-200dca89ab7e,409,complete,insufficient_stock,0.781,831.611,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B069,d2c88edd-e154-4bd8-96bd-958c79150533,409,complete,insufficient_stock,0.796,830.07,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B070,874b24f1-fddc-477e-aca7-fa2c20f8899b,409,complete,insufficient_stock,0.799,835.765,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B071,c9527cd4-6d54-4151-85ce-74f79ca98cc9,409,complete,insufficient_stock,0.801,831.987,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B072,ec769080-897f-4e77-9750-aadffed4ab14,409,complete,insufficient_stock,0.815,831.47,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B073,ae8e56d9-7c68-483b-8c1a-84dc10f53c22,409,complete,insufficient_stock,0.817,832.327,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B074,c0c83dbd-3d0b-482a-9682-8c631a799de9,409,complete,insufficient_stock,0.82,834.09,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B075,90de8c96-626b-43f7-9490-5f39daa3b5a4,409,complete,insufficient_stock,0.823,832.689,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B076,de50f9e5-bd0f-41cc-b13b-fdf5225d72cc,409,complete,insufficient_stock,0.838,835.08,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B077,5f45931d-1702-43ef-a5ae-9077a7a5c124,409,complete,insufficient_stock,0.841,833.474,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B078,ab21cdd4-d640-4548-a39d-ad019da2bcb9,409,complete,insufficient_stock,0.843,833.13,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B079,cfedf145-856a-4d79-a46c-65f2f33f1ee8,409,complete,insufficient_stock,0.846,833.904,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B080,06926dda-ee08-4e9e-bee0-7668daecd9c8,409,complete,insufficient_stock,0.879,835.404,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B081,d93706a9-5012-4a0c-a5ca-8c173a47557d,409,complete,insufficient_stock,0.883,836.847,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B082,b61ea2dc-6db1-4cfe-8c9f-3450303ef6a7,409,complete,insufficient_stock,0.885,835.964,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B083,2a0d5e9f-04ac-43d6-9a3c-23b5f0ed583e,409,complete,insufficient_stock,0.888,834.658,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B084,66d4861b-8329-4e5e-a3fc-5aebd007c4cb,409,complete,insufficient_stock,0.905,836.545,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B085,47a3515f-52e7-4a92-9869-dead7aa40426,409,complete,insufficient_stock,0.908,837.178,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B086,f1fd0114-ded8-4820-b96c-3079a81686c9,409,complete,insufficient_stock,0.91,837.842,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B087,5a882532-3734-478a-a95e-c607855589d4,409,complete,insufficient_stock,0.913,836.35,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B088,846dd5c7-16c5-4d8c-953e-5cebbe526fa0,409,complete,insufficient_stock,0.928,839.306,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B089,cd3d76c2-e770-4aa7-93c4-8174efe24a39,409,complete,insufficient_stock,0.931,840.264,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B090,d09ab934-0993-4450-b94d-f6912c8de4fe,409,complete,insufficient_stock,0.933,838.222,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B091,4801a874-cf57-47a0-b49d-dc9abcc34d7f,409,complete,insufficient_stock,0.936,838.763,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B092,f8110c11-5503-42aa-8d14-1522f5feec18,409,complete,insufficient_stock,0.952,841.471,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B093,3bcf40c5-6c37-47c3-841e-acda0efbf5f2,409,complete,insufficient_stock,0.954,841.059,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B094,b4deb5d6-b144-432e-a654-ba8b95b56e63,409,complete,insufficient_stock,0.957,838.61,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B095,d8bd5da4-3ee1-41f1-988d-b8335dfbe0b1,409,complete,insufficient_stock,0.97,839.125,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B096,be691bdf-c3a8-459a-8392-474d6bdae0bc,409,complete,insufficient_stock,0.973,840.071,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B097,d011e258-b778-4df8-8dff-e75ff9324ff5,409,complete,insufficient_stock,0.976,840.571,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B098,9ee76aa8-6ea0-49d9-bf1d-ef8245cd3ac6,409,complete,insufficient_stock,0.978,841.279,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B099,de86a68a-0cbd-4030-9d34-b94c5228f21a,409,complete,insufficient_stock,0.993,841.359,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
1,B100,ecfb8752-7d8c-4411-b691-e16419bd2b58,409,complete,insufficient_stock,0.996,841.543,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B001,65dac633-df40-4c80-824e-254c5309546d,409,complete,insufficient_stock,0.164,946.52,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B002,14dad89b-d2be-4dfc-906e-82bece878354,409,complete,insufficient_stock,0.211,940.038,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B003,72b86379-c399-4148-ae90-178d2a03e650,409,complete,insufficient_stock,0.216,938.102,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B004,1e0d64b8-5182-4b8e-b7b6-09fd3aba63ed,409,complete,insufficient_stock,0.217,941.088,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B005,5b0a0fda-ec62-4ae2-8f5a-ed1eed5b6b30,409,complete,insufficient_stock,0.218,943.946,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B006,44b2f953-cede-4480-b66b-ea644676f414,201,complete,,0.218,937.553,held_then_confirmed,2026-12-07T20:00:00.000Z,a2f9f41e-b87c-4158-9ed3-9f714c0aea94,2120,1680
2,B007,682767a4-01df-46da-9b72-f961ca7027a5,409,complete,insufficient_stock,0.219,941.682,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B008,3bd99a75-7381-4e6b-927f-0ef02c3de988,409,complete,insufficient_stock,0.22,941.96,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B009,595422d4-5711-4574-b4e3-91ced7da902b,409,complete,insufficient_stock,0.22,944.865,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B010,b4d9764e-dcd6-4b39-b647-4adbfdbf4f2e,409,complete,insufficient_stock,0.244,942.463,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B011,973800bf-405d-4641-adcf-ff3e3ba2bf2b,409,complete,insufficient_stock,0.246,939.178,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B012,f0d4d60f-c96f-4f5c-8c87-adc19a2e9043,409,complete,insufficient_stock,0.247,942.361,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B013,8164449f-fba5-47c1-8a88-dcd0231d298e,409,complete,insufficient_stock,0.247,945.997,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B014,7f9e67b9-a80b-4a07-b2d5-2eb25a0acbfe,409,complete,insufficient_stock,0.248,946.269,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B015,956666d1-ddc7-43e1-8f41-79110332484c,409,complete,insufficient_stock,0.249,949.432,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B016,041ae53a-5c1b-4096-b6de-9d513755f1a8,409,complete,insufficient_stock,0.25,948.441,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B017,4d2f6d2f-6631-4313-8eab-0cded62a4ae3,409,complete,insufficient_stock,0.251,946.948,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B018,8ed846d3-6cb5-45ab-8b09-0b66905b4860,409,complete,insufficient_stock,0.252,946.624,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B019,640b7974-754e-4ed1-bf35-58ce8029a356,409,complete,insufficient_stock,0.253,950.151,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B020,bb4cd3c5-3fb7-4271-915d-67c7e4f1fb4b,409,complete,insufficient_stock,0.254,950.413,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B021,868f2f7a-7d65-4d2f-9f91-b954b6f488c3,409,complete,insufficient_stock,0.255,950.301,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B022,29411918-7df8-4f95-a244-6461fc8f70b0,409,complete,insufficient_stock,0.256,951.779,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B023,facdfb66-0899-4237-ab4e-421ba7185315,409,complete,insufficient_stock,0.257,952.076,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B024,ad047a6e-7d8e-4500-997c-e6b47ad3452a,409,complete,insufficient_stock,0.258,954.648,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B025,66ea9e1c-420a-42b7-be02-3b287f46a8a6,409,complete,insufficient_stock,0.258,952.657,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B026,22509496-5e9a-4ded-9ff2-6bdf9884c8a0,409,complete,insufficient_stock,0.259,954.075,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B027,0a8e6565-606e-4a43-bacc-1108d2d7b021,409,complete,insufficient_stock,0.262,953.425,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B028,a1adff3f-6427-4127-a089-0cef577e1b4b,409,complete,insufficient_stock,0.263,952.2,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B029,24a2c113-7202-4f80-abe7-8a04ed8e1ac7,409,complete,insufficient_stock,0.264,952.536,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B030,a3a8a1fa-2469-402a-8434-10c0ea9e789e,409,complete,insufficient_stock,0.265,959.294,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B031,771e338d-dfff-4514-adef-6934362c961b,409,complete,insufficient_stock,0.266,956.818,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B032,272b44f3-431e-42be-bd08-5936a8499791,409,complete,insufficient_stock,0.267,957.416,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B033,8163a2dc-2a8d-4bd6-922e-0ee6ed4658dc,409,complete,insufficient_stock,0.268,959.738,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B034,f0367499-1361-4a09-ae71-6cd2cc8d5840,409,complete,insufficient_stock,0.268,959.008,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B035,fbee7f4a-2421-4024-b6d2-1ab7fb9f000b,409,complete,insufficient_stock,0.269,958.808,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B036,570ba613-346d-49e8-98d9-6c9970bbaa65,409,complete,insufficient_stock,0.271,957.991,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B037,321e12aa-1e6a-4bc9-8a3a-e50517f5bd81,409,complete,insufficient_stock,0.272,959.816,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B038,6ae7f432-0e88-443b-9047-15faaecdcf3e,409,complete,insufficient_stock,0.273,957.135,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B039,d3621ff1-29b0-4953-8b76-a916e3c76504,409,complete,insufficient_stock,0.274,956.366,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B040,52c82bef-e509-4979-9e99-3c2c4fe39180,409,complete,insufficient_stock,0.337,960.828,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B041,b0a16968-3843-4a90-8439-836172d7104a,409,complete,insufficient_stock,0.338,961.953,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B042,334a6809-fe79-439f-b30b-752c6e9487a2,409,complete,insufficient_stock,0.339,961.079,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B043,2b681584-9d96-42dc-b07c-077ed745b073,409,complete,insufficient_stock,0.339,963.455,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B044,c06752cf-c005-49de-85e5-53d378b5a886,409,complete,insufficient_stock,0.34,963.302,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B045,06d17c3b-52a0-47b0-9f3b-dcdbd4d3e73e,409,complete,insufficient_stock,0.341,962.115,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B046,0e7f8d94-b8d5-4087-9c49-34373af6c324,409,complete,insufficient_stock,0.341,962.202,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B047,19971138-d3f4-4454-8251-15cd57d567c3,409,complete,insufficient_stock,0.342,963.772,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B048,23579550-c7f1-4b9b-83cd-d6028d402c6d,409,complete,insufficient_stock,0.343,962.758,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B049,10e46575-29b1-4dba-abc6-e9446967abc5,409,complete,insufficient_stock,0.344,963.993,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B050,3734b552-8602-4c33-877d-1800990a34d2,409,complete,insufficient_stock,0.344,960.729,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B051,355c3655-bf64-4f16-993e-f4e73787ade4,409,complete,insufficient_stock,0.345,964.355,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B052,63120f01-98e0-48e2-afc5-e20d25fdfad4,409,complete,insufficient_stock,0.345,964.682,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B053,f215d10f-2404-4ea4-af37-482f41892927,409,complete,insufficient_stock,0.346,965.404,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B054,4150112e-5ee5-44d2-80cc-f1192048cc59,409,complete,insufficient_stock,0.346,965.05,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B055,721a92ee-fef0-4370-97a5-962a58778fa1,409,complete,insufficient_stock,0.347,966.285,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B056,97b3d05d-0a3a-4986-8f23-141382a3970a,409,complete,insufficient_stock,0.347,967.861,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B057,98df3391-f7ef-4d78-9e54-54e926b0f578,409,complete,insufficient_stock,0.348,968.321,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B058,8f2ac999-957d-4ee2-bafb-0a31b5126ddf,409,complete,insufficient_stock,0.348,966.502,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B059,de516e76-98d7-4954-925c-1aaad97efc1d,409,complete,insufficient_stock,0.349,965.519,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B060,179b1857-4f84-4885-9a22-b501fefeacdf,409,complete,insufficient_stock,0.349,965.592,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B061,5d54ff57-dab4-4f4f-acb2-83bc8043cb49,409,complete,insufficient_stock,0.35,967.642,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B062,4fcf3f6d-f456-4b56-a301-40bf7760b64d,409,complete,insufficient_stock,0.351,967.352,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B063,a1b6d2ba-54d4-4573-9f95-598e88f6935d,409,complete,insufficient_stock,0.351,970.024,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B064,26badc06-8ab7-429e-88f7-188018e8fea1,409,complete,insufficient_stock,0.352,971.793,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B065,af8309f7-a7cf-409c-98fd-3274b240c99b,409,complete,insufficient_stock,0.353,970.428,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B066,5d6689cb-f83f-40c6-8822-265dbbb7cb4f,409,complete,insufficient_stock,0.354,970.139,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B067,52a3f9b4-d467-4e0e-a407-cf6f5deaea19,409,complete,insufficient_stock,0.355,968.952,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B068,a6a1231e-3a16-41ea-806a-64526eeba152,409,complete,insufficient_stock,0.355,971.98,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B069,eada4e1a-5f9d-4934-aba0-e293639e795d,409,complete,insufficient_stock,0.356,971.178,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B070,ef689cf1-d685-4134-8bc8-1128a21f489b,409,complete,insufficient_stock,0.357,973.387,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B071,cf9f63ab-705c-4b63-8997-d90d5c76658d,409,complete,insufficient_stock,0.357,972.31,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B072,17d86784-db7e-4322-b22b-d5c6249700c2,409,complete,insufficient_stock,0.358,973.472,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B073,16193a0e-d14a-49ff-a700-0558a961ef84,409,complete,insufficient_stock,0.359,972.9,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B074,4447cc39-dc4e-4c83-a5ab-6aa56e818dc0,409,complete,insufficient_stock,0.359,972.47,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B075,5690153f-ebbb-4a78-b227-48c3f8cf893e,409,complete,insufficient_stock,0.36,974.548,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B076,6c4159bf-d369-4784-aed1-4c0526199ea8,409,complete,insufficient_stock,0.36,974.155,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B077,23ed5192-2afa-4edb-9461-20d5171c12fa,409,complete,insufficient_stock,0.361,975.273,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B078,10c71687-94e1-42ab-8786-cb781a524e49,409,complete,insufficient_stock,0.362,975.194,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B079,91bdd8b0-1444-40f4-a51a-63c0c9e2e2c0,409,complete,insufficient_stock,0.362,975.133,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B080,31c880ac-e6c4-4e1d-808a-d43f06d2bd41,409,complete,insufficient_stock,0.363,978.607,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B081,0b467f00-2d63-467c-aeab-481944e702ac,409,complete,insufficient_stock,0.365,974.989,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B082,0716c390-bb18-4a67-9c7c-2ec39290ead7,409,complete,insufficient_stock,0.366,978.401,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B083,39c1bfdf-0cf2-4a29-90ff-7c1cf6fc6280,409,complete,insufficient_stock,0.367,979.048,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B084,f687a84f-1d27-4430-bbb8-929c1b585ec7,409,complete,insufficient_stock,0.367,975.752,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B085,3736902d-323b-4085-9339-5055d3c547e7,409,complete,insufficient_stock,0.368,976.401,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B086,7958164f-009c-4b96-b070-e8d4d04ea1f9,409,complete,insufficient_stock,0.369,976.149,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B087,2ff47fbd-d673-49ed-8b68-90fe08c49680,409,complete,insufficient_stock,0.37,976.89,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B088,5b31494b-4314-45c6-aa38-a6e70532db7d,409,complete,insufficient_stock,0.371,979.196,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B089,0710a74f-e807-47fc-84e5-5ffd8ddf875b,409,complete,insufficient_stock,0.372,981.203,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B090,132d51a0-32a2-4dd8-91a6-76fedccd9407,409,complete,insufficient_stock,0.373,980.793,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B091,b18e36c3-17e0-4558-b5c7-ceebce4ce092,409,complete,insufficient_stock,0.373,982.48,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B092,d2a51c46-6459-48f0-aafc-25af5084ccdd,409,complete,insufficient_stock,0.374,979.677,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B093,b2784292-02ed-4e6e-bd82-86a822d5618f,409,complete,insufficient_stock,0.375,983.358,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B094,d2f41f15-2809-494f-8fcf-16ea81b5dfcb,409,complete,insufficient_stock,0.381,980.012,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B095,17c68d27-1cfe-4c57-8bf2-3cffeec06f45,409,complete,insufficient_stock,0.411,982.138,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B096,d84e0e9b-11c1-4e21-8fdd-c9350b3ae0a3,409,complete,insufficient_stock,0.412,983.185,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B097,c0ce76e7-1925-439c-af11-1ccc8ae412f9,409,complete,insufficient_stock,0.413,982.653,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B098,0ed12353-19b3-4f58-af4d-791e8f817416,409,complete,insufficient_stock,0.414,983.293,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B099,82885714-af90-4ad9-94b6-c1b94de3380b,409,complete,insufficient_stock,0.415,983.419,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
2,B100,c5634dc8-0099-4ceb-b89f-9cecb10e4748,409,complete,insufficient_stock,0.415,983.683,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B001,37dc4c2d-2e50-43f1-a47d-de658dc89e8c,409,complete,insufficient_stock,0.087,772.181,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B002,30e7812e-74b8-45d2-96af-402607051b52,409,complete,insufficient_stock,0.1,768.623,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B003,f96e8595-3aa7-4abb-91d1-7ac86e7bc2bf,409,complete,insufficient_stock,0.101,775.046,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B004,64c42e77-bb3b-4e68-ae4c-76a05e443e11,409,complete,insufficient_stock,0.101,772.967,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B005,068c9da9-0731-4748-b376-24e15b53b459,201,complete,,0.101,767.354,held_then_confirmed,2026-12-07T20:00:00.000Z,547f00d3-e929-42b0-8fbc-99b89251c0c6,2120,1680
3,B006,5b345922-cc92-4e93-80ae-73b83ee755fa,409,complete,insufficient_stock,0.102,774,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B007,a0148108-1f57-4875-98cd-298151258cdd,409,complete,insufficient_stock,0.102,769.946,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B008,fc1714a3-f6d9-4958-921d-c2275a77bf0f,409,complete,insufficient_stock,0.103,770.535,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B009,d7888b0d-4def-44d6-a777-d808b1db74f7,409,complete,insufficient_stock,0.103,775.175,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B010,a430d9b2-1d21-4de3-8621-9afb9426dcd8,409,complete,insufficient_stock,0.104,771.892,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B011,ff487305-9e1e-4a85-ac28-c019a02f053b,409,complete,insufficient_stock,0.104,773.662,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B012,0fa74048-1a16-4560-b8bf-a4a46378d7bd,409,complete,insufficient_stock,0.105,773.397,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B013,74153327-d0c5-4037-9e58-0bace957f3b1,409,complete,insufficient_stock,0.105,778.267,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B014,2655da5b-6bd4-4ee8-bb4d-cecc1aa4dad7,409,complete,insufficient_stock,0.105,775.694,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B015,7aec5280-9591-4044-bb1d-65fcbc5beb5b,409,complete,insufficient_stock,0.106,775.588,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B016,941ed50c-6a17-45c4-9726-3bd1fe32f260,409,complete,insufficient_stock,0.106,777.807,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B017,c4d4ecb7-f5c7-43ff-8971-65572e4be71e,409,complete,insufficient_stock,0.107,777.373,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B018,495f2999-0411-4cde-bff4-e6a319c803ef,409,complete,insufficient_stock,0.107,777.221,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B019,e032a586-fe50-4219-bc66-9a88866b5267,409,complete,insufficient_stock,0.107,778.844,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B020,7e5eda4c-fe5c-4506-ad7b-59700e47c3e5,409,complete,insufficient_stock,0.108,780.336,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B021,1a7ce5c1-444c-4cad-a0e5-68c0ccb2397d,409,complete,insufficient_stock,0.108,782.318,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B022,958a70ab-11e3-4d9e-8c04-bc69cd2c0852,409,complete,insufficient_stock,0.109,779.48,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B023,d57d9f10-9f1f-440f-963b-3f4573fc5bf7,409,complete,insufficient_stock,0.109,781.303,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B024,22201c00-abb2-472a-a323-0d42b1571d41,409,complete,insufficient_stock,0.109,781.889,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B025,8709a549-0301-4625-ae4c-4fb9966e6ebd,409,complete,insufficient_stock,0.11,779.332,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B026,55c47755-d877-4b23-8bd0-bbf062169210,409,complete,insufficient_stock,0.11,782.98,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B027,5e9a8130-083e-467f-8692-6e733c2fc1e5,409,complete,insufficient_stock,0.11,781.634,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B028,68ca5e43-2306-45db-ac44-c5f18e577c0f,409,complete,insufficient_stock,0.111,783.221,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B029,0e70d9d9-bc58-4bbc-8850-eb2598ed8392,409,complete,insufficient_stock,0.111,783.755,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B030,fa5da8eb-fd00-4cf2-9997-7ad479368a85,409,complete,insufficient_stock,0.112,783.828,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B031,de927ed8-cbec-46ef-bc8e-3fda6b92fdfc,409,complete,insufficient_stock,0.112,784.046,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B032,7c565e0e-3967-4324-993b-0ee2b4444c99,409,complete,insufficient_stock,0.112,783.891,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B033,b0fb2ee2-e935-4b1e-9079-2ac988f556c2,409,complete,insufficient_stock,0.113,785.647,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B034,ede4cf9b-5652-4f92-ac3b-09468d2397be,409,complete,insufficient_stock,0.113,785.974,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B035,9cd65e12-a42b-4526-8ce2-a5caedd3d5aa,409,complete,insufficient_stock,0.114,785.476,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B036,1982ea31-6616-4336-a240-bd587c61e2c4,409,complete,insufficient_stock,0.114,785.763,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B037,3b3c22a3-df88-4bca-a540-e067dd464c3b,409,complete,insufficient_stock,0.114,786.054,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B038,42d1fad7-bfc1-4a09-ad04-4d65a722d751,409,complete,insufficient_stock,0.115,787.844,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B039,e8d09031-fdbf-489a-a765-ec396ea50134,409,complete,insufficient_stock,0.115,787.342,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B040,f8b434e2-abed-4af2-a242-26d7436ad512,409,complete,insufficient_stock,0.115,787.668,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B041,fffacd40-e09e-4b05-b9b4-c395f1002562,409,complete,insufficient_stock,0.116,788.398,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B042,2301dc7d-0b00-47d7-88f9-82c03c6506e2,409,complete,insufficient_stock,0.116,787.941,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B043,efbdcb46-47a1-4842-863f-59c50e7028ab,409,complete,insufficient_stock,0.116,789.416,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B044,250ed801-ac60-469c-a515-fb9cd6dc0d7c,409,complete,insufficient_stock,0.117,789.519,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B045,9446c9a5-e983-486e-8850-2ee0bca1387d,409,complete,insufficient_stock,0.117,790.312,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B046,43ab4759-f39f-450d-8a2a-093b267c5f53,409,complete,insufficient_stock,0.118,788.715,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B047,2d722de8-3753-4e66-ab0d-d45f6bd94970,409,complete,insufficient_stock,0.118,792.294,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B048,a8f93352-3b27-4cde-998d-4dcacf79c33d,409,complete,insufficient_stock,0.118,789.344,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B049,908d1562-8b01-435a-9ef8-ba7c63cea8b6,409,complete,insufficient_stock,0.119,789.877,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B050,01d09212-da34-431f-995f-21d95cf84938,409,complete,insufficient_stock,0.119,792.408,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B051,7b55c3c3-6f3d-4c62-b800-7be9d402d597,409,complete,insufficient_stock,0.12,791.17,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B052,1528666a-2fc4-4c94-8db5-4437d78abf0d,409,complete,insufficient_stock,0.12,793.132,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B053,6c180b33-16b6-486c-acbb-5c792c3e24c8,409,complete,insufficient_stock,0.12,792.174,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B054,84bc990d-b17f-4d83-9e5c-3a10b890de84,409,complete,insufficient_stock,0.121,794.957,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B055,59edda9b-2da8-4f04-b76f-a4ad85637ee6,409,complete,insufficient_stock,0.121,793.742,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B056,5f376875-dcdc-4753-8132-f0ce8523e53a,409,complete,insufficient_stock,0.121,793.481,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B057,646900ee-3adb-4216-9ae6-792c2e570b26,409,complete,insufficient_stock,0.122,793.57,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B058,608913ec-3c0e-45b1-8419-c955b6798652,409,complete,insufficient_stock,0.122,796.127,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B059,66ead05a-c904-41f0-bce5-2fe8c8f9030f,409,complete,insufficient_stock,0.123,795.939,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B060,be8861f3-4038-49a3-aa75-85d2d358d2fa,409,complete,insufficient_stock,0.123,795.146,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B061,5ac0db62-606d-488f-afd5-683bfbee1ae6,409,complete,insufficient_stock,0.123,794.731,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B062,67f471cc-3059-436b-895a-4c218347e2d7,409,complete,insufficient_stock,0.124,795.597,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B063,fc6c25b8-2029-479f-ac60-2b465b1e1428,409,complete,insufficient_stock,0.124,796.492,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B064,6e122120-aa58-4a37-85ad-074131bea4e7,409,complete,insufficient_stock,0.125,797.466,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B065,67b0dde7-be00-4297-9596-2f9fb6167868,409,complete,insufficient_stock,0.125,797.998,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B066,28c8c147-4198-4d70-8497-dbeef7e80dad,409,complete,insufficient_stock,0.125,798.775,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B067,9c63136a-0d88-412d-b189-99252d27b181,409,complete,insufficient_stock,0.126,797.245,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B068,d83216e9-21d3-407e-87db-087822d78ec3,409,complete,insufficient_stock,0.126,797.819,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B069,0bf48936-d9b1-4067-abf2-0d54ae1ab523,409,complete,insufficient_stock,0.126,799.99,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B070,5838ac37-c269-4f91-9b69-18817bcb27c2,409,complete,insufficient_stock,0.127,798.632,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B071,5f4bc335-2f79-48d2-a4ac-4449c1d4cebe,409,complete,insufficient_stock,0.127,798.545,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B072,8f60a131-3e20-47a3-ab6c-08ff0a4d3420,409,complete,insufficient_stock,0.128,800.31,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B073,9c392ebc-82d3-4456-b6b5-9f8b61ea288a,409,complete,insufficient_stock,0.128,800.2,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B074,f29c389b-39e6-4326-9607-909024c02edf,409,complete,insufficient_stock,0.128,801.19,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B075,89a9acf4-45e3-4148-87a8-168fe30656cc,409,complete,insufficient_stock,0.129,800.613,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B076,58cd34f9-eda8-43d9-bed1-2d9bd1bee4e5,409,complete,insufficient_stock,0.129,801.647,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B077,6669fea6-57fe-42ea-9d5a-44080dc6cf3e,409,complete,insufficient_stock,0.13,802.554,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B078,388e780c-6c3c-437c-b76c-ef0e1fb3d3e3,409,complete,insufficient_stock,0.13,801.76,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B079,8b118576-8457-46c9-a593-362fb1034f2c,409,complete,insufficient_stock,0.13,802.827,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B080,c5daf607-249a-4d24-ab5e-e6721971fff0,409,complete,insufficient_stock,0.131,804.353,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B081,8dd92b0d-a308-462f-a914-eba28b914f01,409,complete,insufficient_stock,0.131,803.395,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B082,7f23e34b-539f-4ebd-92f7-8a61f59d80a9,409,complete,insufficient_stock,0.132,801.095,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B083,35fdeb1f-d432-4147-96ba-5326a6e65d42,409,complete,insufficient_stock,0.132,804.802,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B084,4524c7af-1545-4277-a660-4bf12e132da5,409,complete,insufficient_stock,0.132,803.976,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B085,d374d2c6-85ab-43e9-bb1c-329e0dd96689,409,complete,insufficient_stock,0.133,803.666,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B086,b287e568-1cf5-4523-9724-2df36a6ebf7a,409,complete,insufficient_stock,0.134,803.573,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B087,a57556f8-8d9f-4d13-b5e9-f091850b9f09,409,complete,insufficient_stock,0.135,802.44,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B088,8426e018-a8af-45e2-9b38-e533985ecee2,409,complete,insufficient_stock,0.135,808.557,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B089,d58a3544-06ed-4f42-8ef4-39f0da9a8c2f,409,complete,insufficient_stock,0.136,808.868,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B090,816c7f5a-80de-47b6-8565-8df169264a7b,409,complete,insufficient_stock,0.137,806.323,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B091,d3b6383c-7516-4b70-a8b7-5c84a5a35cfd,409,complete,insufficient_stock,0.138,806.892,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B092,d95322f7-e823-451f-b2da-d4b6c12bb9d7,409,complete,insufficient_stock,0.138,804.725,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B093,7fd60a6f-81e5-490b-8c33-08ef37d042a9,409,complete,insufficient_stock,0.139,807.475,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B094,b363b5eb-11a1-4184-8a53-85dfdc54399e,409,complete,insufficient_stock,0.139,806.765,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B095,7ca7984f-8412-422a-b126-584ac1daed2e,409,complete,insufficient_stock,0.14,809.38,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B096,61cabaf6-fcdc-4ef9-bd46-12b57de2763c,409,complete,insufficient_stock,0.141,808.73,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B097,c3dcc400-19b2-47bf-87e6-4a22db8ea5b8,409,complete,insufficient_stock,0.142,809.24,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B098,698bc08b-d455-49c5-9f89-07df309ff3e6,409,complete,insufficient_stock,0.142,809.172,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B099,c1edba93-84b4-4d6b-90dc-b0c310048892,409,complete,insufficient_stock,0.143,809.625,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
3,B100,6387b38c-5c61-4395-91e2-a2b288cdc502,409,complete,insufficient_stock,0.143,809.521,insufficient_stock,2026-12-07T20:00:00.000Z,,0,0
```

## Appendix B · Barrier samples and audit rows

Each sample is one observer query. `ms` is monotonic from the barrier, `http` is in-flight injected checkout requests, `pool_open`, `pool_idle` and `pool_wait` are the app pool counters, `pg_active` excludes the observer and controlled lock holder, `stock_lock_wait` counts blocked stock-lock queries, `blocked_by_control` counts direct waits on the controlled holder, and `on_hand` and `held` come from the sampled stock row.

CSV SHA-256 `60f67bd8b52d71c762ced3a51e66f0847f0a0a48b4abcc46807f3e96c9d037e0`

```csv
trial,ms,http,pool_open,pool_idle,pool_wait,pg_active,stock_lock_wait,blocked_by_control,on_hand,held
1,19.918,100,1,1,0,0,0,0,1,0
1,40.63,100,10,0,90,0,0,0,1,0
1,57.2,100,10,0,90,2,0,0,1,0
1,73.214,100,10,0,88,6,0,0,1,0
1,89.104,100,10,0,78,2,0,0,1,0
1,105.621,100,10,0,67,3,0,0,1,0
1,121.963,100,10,0,57,1,0,0,1,0
1,138.78,100,10,0,48,1,0,0,1,0
1,154.814,100,10,0,42,0,0,0,1,0
1,170.478,100,10,0,35,2,0,0,1,0
1,186.631,100,10,0,27,1,0,0,1,0
1,203.493,100,10,0,20,2,0,0,1,0
1,220.158,100,10,0,13,1,0,0,1,0
1,237.448,100,10,0,4,1,0,0,1,0
1,253.745,100,10,6,0,4,4,1,1,0
1,269.946,100,10,6,0,4,4,1,1,0
1,286.069,100,10,6,0,4,4,1,1,0
1,302.135,100,10,6,0,4,4,1,1,0
1,318.195,100,10,6,0,4,4,1,1,0
1,334.225,100,10,6,0,4,4,1,1,0
1,350.248,100,10,6,0,4,4,1,1,0
1,367.699,100,10,6,0,4,4,1,1,0
1,384.104,100,10,6,0,4,4,1,1,0
1,400.474,100,10,6,0,4,4,1,1,0
1,416.711,100,10,6,0,4,4,1,1,0
1,432.959,100,10,6,0,4,4,1,1,0
1,449.65,100,10,6,0,4,4,1,1,0
1,465.087,100,10,6,0,4,3,0,1,0
1,480.987,100,10,6,0,3,3,0,1,1
1,496.982,100,10,6,0,3,3,0,1,1
1,512.921,100,10,6,0,4,3,0,1,1
1,528.802,100,10,6,0,3,3,0,1,1
1,544.139,100,10,6,0,4,3,0,1,1
1,560.471,100,10,6,0,3,3,0,1,1
1,575.881,100,10,6,0,4,3,0,1,1
1,591.835,100,10,6,0,3,3,0,1,1
1,606.783,100,10,6,0,4,2,0,1,1
1,622,100,10,6,0,3,3,0,1,1
1,637.809,100,10,6,0,3,3,0,1,1
1,653.865,100,10,6,0,3,2,0,1,1
1,670.229,100,10,6,0,3,3,0,1,1
1,686.227,100,10,6,0,4,3,0,1,1
1,702.155,100,10,6,0,4,2,0,1,1
1,717.746,100,10,6,0,3,2,0,1,1
1,732.692,100,10,6,0,2,2,0,1,1
1,748.044,100,10,6,0,4,3,0,1,1
1,763.896,100,10,6,0,2,2,0,1,1
1,781.047,100,10,6,0,3,3,0,1,1
1,797.05,91,10,3,0,4,0,0,1,1
1,813.873,60,10,0,0,5,0,0,1,1
1,830.89,32,10,1,0,5,0,0,1,1
2,6.891,100,1,1,0,0,0,0,1,0
2,23.504,100,10,0,90,2,0,0,1,0
2,39.11,100,10,0,87,4,0,0,1,0
2,56.046,100,10,0,82,2,0,0,1,0
2,73.356,100,10,0,74,2,0,0,1,0
2,90.45,100,10,0,65,0,0,0,1,0
2,107.174,100,10,0,59,2,0,0,1,0
2,123.611,100,10,0,53,4,0,0,1,0
2,140.757,100,10,0,44,1,0,0,1,0
2,157.15,100,10,0,34,2,0,0,1,0
2,173.59,100,10,0,25,2,0,0,1,0
2,189.465,100,10,0,17,1,0,0,1,0
2,205.296,100,10,0,8,3,0,0,1,0
2,220.613,100,10,3,0,4,4,1,1,0
2,235.712,100,10,6,0,4,4,1,1,0
2,251.691,100,10,6,0,4,4,1,1,0
2,267.679,100,10,6,0,4,4,1,1,0
2,283.957,100,10,6,0,4,4,1,1,0
2,299.903,100,10,6,0,4,4,1,1,0
2,316.148,100,10,6,0,4,4,1,1,0
2,332.252,100,10,6,0,4,4,1,1,0
2,348.283,100,10,6,0,4,4,1,1,0
2,364.738,100,10,6,0,4,4,1,1,0
2,385.034,100,10,6,0,4,4,1,1,0
2,401.528,100,10,6,0,4,4,1,1,0
2,417.817,100,10,6,0,4,4,1,1,0
2,433.925,100,10,6,0,4,4,1,1,0
2,450.292,100,10,6,0,4,4,1,1,0
2,466.913,100,10,6,0,4,3,0,1,0
2,483.156,100,10,6,0,3,2,0,1,1
2,498.753,100,10,6,0,3,2,0,1,1
2,514.611,100,10,6,0,3,3,0,1,1
2,529.6,100,10,6,0,3,2,0,1,1
2,544.599,100,10,6,0,3,2,0,1,1
2,559.603,100,10,6,0,3,2,0,1,1
2,574.884,100,10,6,0,3,3,0,1,1
2,590.972,100,10,6,0,3,3,0,1,1
2,607.148,100,10,6,0,3,3,0,1,1
2,623.79,100,10,6,0,3,3,0,1,1
2,681.327,100,10,6,0,3,3,0,1,1
2,699.421,100,10,6,0,4,3,0,1,1
2,714.819,100,10,6,0,4,2,0,1,1
2,730.563,100,10,6,0,4,3,0,1,1
2,745.737,100,10,6,0,3,3,0,1,1
2,761.657,100,10,6,0,3,3,0,1,1
2,776.932,100,10,6,0,2,2,0,1,1
2,799.717,100,10,6,0,4,3,0,1,1
2,815.962,100,10,6,0,4,3,0,1,1
2,831.77,100,10,6,0,4,3,0,1,1
2,847.751,100,10,6,0,4,3,0,1,1
2,863.727,100,10,6,0,4,3,0,1,1
2,880.775,100,10,6,0,3,3,0,1,1
2,896.532,100,10,6,0,3,3,0,1,1
2,911.936,100,10,6,0,3,3,0,1,1
2,927.663,100,10,6,0,3,3,0,1,1
2,942.772,91,10,5,0,2,1,0,1,1
2,959.876,61,10,2,0,3,0,0,1,1
2,975.806,19,10,1,0,5,0,0,1,1
3,6.597,100,1,1,0,0,0,0,1,0
3,23.606,100,10,0,90,6,0,0,1,0
3,40.188,100,10,0,87,5,0,0,1,0
3,56.552,100,10,0,76,2,0,0,1,0
3,73.347,100,10,0,69,4,0,0,1,0
3,89.615,100,10,0,56,2,0,0,1,0
3,106.464,100,10,0,46,3,0,0,1,0
3,124.582,100,10,0,36,2,0,0,1,0
3,141.402,100,10,0,25,3,0,0,1,0
3,157.13,100,10,0,13,2,0,0,1,0
3,173.194,100,10,0,4,3,0,0,1,0
3,188.604,100,10,6,0,4,4,1,1,0
3,204.731,100,10,6,0,4,4,1,1,0
3,220.676,100,10,6,0,4,4,1,1,0
3,236.571,100,10,6,0,4,4,1,1,0
3,252.604,100,10,6,0,4,4,1,1,0
3,268.557,100,10,6,0,4,4,1,1,0
3,284.791,100,10,6,0,4,4,1,1,0
3,301.089,100,10,6,0,4,4,1,1,0
3,317.23,100,10,6,0,4,4,1,1,0
3,333.308,100,10,6,0,4,4,1,1,0
3,348.53,100,10,6,0,4,4,1,1,0
3,364.556,100,10,6,0,4,4,1,1,0
3,380.468,100,10,6,0,4,4,1,1,0
3,396.325,100,10,6,0,4,4,1,1,0
3,412.244,100,10,6,0,4,4,1,1,0
3,428.096,100,10,6,0,4,4,1,1,0
3,444.192,100,10,6,0,4,4,1,1,0
3,459.73,100,10,6,0,4,3,0,1,0
3,475.433,100,10,6,0,4,3,0,1,1
3,490.57,100,10,6,0,3,3,0,1,1
3,506.599,100,10,6,0,3,2,0,1,1
3,522.366,100,10,6,0,2,2,0,1,1
3,537.49,100,10,6,0,3,3,0,1,1
3,552.667,100,10,6,0,4,3,0,1,1
3,568.544,100,10,6,0,3,3,0,1,1
3,584.701,100,10,6,0,4,3,0,1,1
3,600.54,100,10,6,0,3,3,0,1,1
3,616.917,100,10,6,0,4,3,0,1,1
3,632.606,100,10,6,0,4,3,0,1,1
3,648.539,100,10,6,0,3,3,0,1,1
3,664.585,100,10,6,0,3,3,0,1,1
3,680.589,100,10,6,0,3,3,0,1,1
3,696.724,100,10,6,0,4,3,0,1,1
3,712.369,100,10,6,0,4,3,0,1,1
3,727.731,100,10,6,0,3,2,0,1,1
3,743.622,100,10,6,0,3,2,0,1,1
3,759.76,100,10,6,0,3,3,0,1,1
3,775.727,86,10,6,0,5,0,0,1,1
3,792.329,49,10,1,0,5,0,0,1,1
3,807.783,8,10,2,0,4,0,0,1,1
```

These JSON rows preserve the PostgreSQL accounting and chronology checks for each trial. The complete request-by-request timing is in Appendix A.

```json
[
  {
    "trial": 1,
    "runId": "b160c21c843a",
    "dbName": "sah_test_b160c21c843a",
    "versions": {
      "postgres": "16.16 (Debian 16.16-1.pgdg13+1)",
      "postgis": "3.7.0",
      "maxConnections": 100,
      "trackCommit": "on"
    },
    "virtualStart": "2026-12-07T20:00:00.000Z",
    "prepared": {
      "buyers": 100,
      "authenticatedTokens": 100,
      "rawFakeCardLabels": 1,
      "offerIds": 100,
      "intents": 100,
      "idempotencyKeys": 100,
      "termDigests": 1,
      "basketDigests": 1
    },
    "instruments": {
      "scopedMethods": 100,
      "customerReferences": 100,
      "setupReferences": 100
    },
    "before": {
      "sessions": 0,
      "reservations": 0,
      "attempts": 0,
      "offers": 100
    },
    "hold": {
      "id": "10090884-08c5-4149-8bcd-35e8c73b6004",
      "orderHeldAt": "2026-12-07T20:00:00.000Z",
      "bufferEndsAt": "2026-12-07T20:05:00.000Z",
      "reservationHeldAt": "2026-12-07T20:00:00.000Z",
      "reservationResolvedAt": null,
      "quantity": 1,
      "status": "held",
      "reservationCommitWallAt": "2026-12-03T03:25:45.284Z",
      "orderCommitWallAt": "2026-12-03T03:25:45.284Z"
    },
    "release": {
      "releasedAt": "2026-12-07T20:05:00.000Z",
      "responseDeadlineAt": "2026-12-07T20:35:00.000Z",
      "releaseCommitWallAt": "2026-12-03T03:25:46.070Z"
    },
    "acceptanceHttp": 202,
    "signedFakeEventHttp": 200,
    "capture": {
      "id": "0c579d2a-7a29-49cd-97dc-98476cb11674",
      "sellerOrderId": "10090884-08c5-4149-8bcd-35e8c73b6004",
      "currency": "USD",
      "postedAt": "2026-12-07T20:05:00.000Z",
      "sameVerifiedObject": true,
      "balance": 0,
      "captureMinor": 2120,
      "payableCreditMinor": -1680,
      "payableOwner": "00000000-0000-4000-8000-000000000501"
    },
    "payable": {
      "id": "3b478ab8-7153-4a55-a019-b8994d431440",
      "sellerOrderId": "10090884-08c5-4149-8bcd-35e8c73b6004",
      "makerId": "00000000-0000-4000-8000-000000000501",
      "status": "pending",
      "currency": "USD",
      "amount": 1680,
      "createdAt": "2026-12-07T20:05:00.000Z",
      "earnedAt": null,
      "eligibleAt": null
    },
    "statement": {
      "sellerOrderId": "10090884-08c5-4149-8bcd-35e8c73b6004",
      "payableMinor": 1680,
      "payableStatus": "pending",
      "eligibleAt": null
    },
    "moves": [
      {
        "kind": "batch_add",
        "quantity": 1,
        "reason": "synthetic sandbox seed",
        "sellerOrderId": null,
        "at": "2026-11-19T00:00:00+00:00"
      },
      {
        "kind": "sale_commit",
        "quantity": 1,
        "reason": "verified payment",
        "sellerOrderId": "10090884-08c5-4149-8bcd-35e8c73b6004",
        "at": "2026-12-07T20:05:00+00:00"
      }
    ],
    "sale": {
      "sellerOrderId": "10090884-08c5-4149-8bcd-35e8c73b6004",
      "quantity": 1,
      "at": "2026-12-07T20:05:00.000Z"
    },
    "constraints": [
      {
        "definition": "CHECK ((held <= on_hand))",
        "validated": true
      },
      {
        "definition": "CHECK ((held >= 0))",
        "validated": true
      },
      {
        "definition": "CHECK ((on_hand >= 0))",
        "validated": true
      }
    ],
    "integrity": {
      "invalidStock": 0,
      "claims": 100,
      "orders": 1,
      "attempts": 1,
      "returnCaptures": 0,
      "committedReservations": 1
    },
    "cleanup": {
      "markerVerified": true,
      "dropResult": "dropped",
      "databaseRowsAfter": 0
    },
    "barrier": {
      "barrierWallAt": "2026-12-03T03:25:44.819Z",
      "lock": {
        "releasedMs": 451.056,
        "durationMs": 451.341
      },
      "peak": 100,
      "issueSpanMs": 0.653,
      "poolLimit": 10,
      "admitLimit": 4,
      "maxPoolWait": 90,
      "maxStockWait": 4,
      "maxBlockedByControl": 1,
      "maxAppActive": 6,
      "lastReplyMs": 841.543
    }
  },
  {
    "trial": 2,
    "runId": "b854063d6ade",
    "dbName": "sah_test_b854063d6ade",
    "versions": {
      "postgres": "16.16 (Debian 16.16-1.pgdg13+1)",
      "postgis": "3.7.0",
      "maxConnections": 100,
      "trackCommit": "on"
    },
    "virtualStart": "2026-12-07T20:00:00.000Z",
    "prepared": {
      "buyers": 100,
      "authenticatedTokens": 100,
      "rawFakeCardLabels": 1,
      "offerIds": 100,
      "intents": 100,
      "idempotencyKeys": 100,
      "termDigests": 1,
      "basketDigests": 1
    },
    "instruments": {
      "scopedMethods": 100,
      "customerReferences": 100,
      "setupReferences": 100
    },
    "before": {
      "sessions": 0,
      "reservations": 0,
      "attempts": 0,
      "offers": 100
    },
    "hold": {
      "id": "a2f9f41e-b87c-4158-9ed3-9f714c0aea94",
      "orderHeldAt": "2026-12-07T20:00:00.000Z",
      "bufferEndsAt": "2026-12-07T20:05:00.000Z",
      "reservationHeldAt": "2026-12-07T20:00:00.000Z",
      "reservationResolvedAt": null,
      "quantity": 1,
      "status": "held",
      "reservationCommitWallAt": "2026-12-03T03:25:48.084Z",
      "orderCommitWallAt": "2026-12-03T03:25:48.084Z"
    },
    "release": {
      "releasedAt": "2026-12-07T20:05:00.000Z",
      "responseDeadlineAt": "2026-12-07T20:35:00.000Z",
      "releaseCommitWallAt": "2026-12-03T03:25:49.026Z"
    },
    "acceptanceHttp": 202,
    "signedFakeEventHttp": 200,
    "capture": {
      "id": "c94569e0-e69d-4f4d-ad9c-d886638f6f6a",
      "sellerOrderId": "a2f9f41e-b87c-4158-9ed3-9f714c0aea94",
      "currency": "USD",
      "postedAt": "2026-12-07T20:05:00.000Z",
      "sameVerifiedObject": true,
      "balance": 0,
      "captureMinor": 2120,
      "payableCreditMinor": -1680,
      "payableOwner": "00000000-0000-4000-8000-000000000501"
    },
    "payable": {
      "id": "fb89eaff-da6b-4f43-87b8-55953c3cabba",
      "sellerOrderId": "a2f9f41e-b87c-4158-9ed3-9f714c0aea94",
      "makerId": "00000000-0000-4000-8000-000000000501",
      "status": "pending",
      "currency": "USD",
      "amount": 1680,
      "createdAt": "2026-12-07T20:05:00.000Z",
      "earnedAt": null,
      "eligibleAt": null
    },
    "statement": {
      "sellerOrderId": "a2f9f41e-b87c-4158-9ed3-9f714c0aea94",
      "payableMinor": 1680,
      "payableStatus": "pending",
      "eligibleAt": null
    },
    "moves": [
      {
        "kind": "batch_add",
        "quantity": 1,
        "reason": "synthetic sandbox seed",
        "sellerOrderId": null,
        "at": "2026-11-19T00:00:00+00:00"
      },
      {
        "kind": "sale_commit",
        "quantity": 1,
        "reason": "verified payment",
        "sellerOrderId": "a2f9f41e-b87c-4158-9ed3-9f714c0aea94",
        "at": "2026-12-07T20:05:00+00:00"
      }
    ],
    "sale": {
      "sellerOrderId": "a2f9f41e-b87c-4158-9ed3-9f714c0aea94",
      "quantity": 1,
      "at": "2026-12-07T20:05:00.000Z"
    },
    "constraints": [
      {
        "definition": "CHECK ((held <= on_hand))",
        "validated": true
      },
      {
        "definition": "CHECK ((held >= 0))",
        "validated": true
      },
      {
        "definition": "CHECK ((on_hand >= 0))",
        "validated": true
      }
    ],
    "integrity": {
      "invalidStock": 0,
      "claims": 100,
      "orders": 1,
      "attempts": 1,
      "returnCaptures": 0,
      "committedReservations": 1
    },
    "cleanup": {
      "markerVerified": true,
      "dropResult": "dropped",
      "databaseRowsAfter": 0
    },
    "barrier": {
      "barrierWallAt": "2026-12-03T03:25:47.617Z",
      "lock": {
        "releasedMs": 450.744,
        "durationMs": 450.809
      },
      "peak": 100,
      "issueSpanMs": 0.251,
      "poolLimit": 10,
      "admitLimit": 4,
      "maxPoolWait": 90,
      "maxStockWait": 4,
      "maxBlockedByControl": 1,
      "maxAppActive": 5,
      "lastReplyMs": 983.683
    }
  },
  {
    "trial": 3,
    "runId": "959e6dfca096",
    "dbName": "sah_test_959e6dfca096",
    "versions": {
      "postgres": "16.16 (Debian 16.16-1.pgdg13+1)",
      "postgis": "3.7.0",
      "maxConnections": 100,
      "trackCommit": "on"
    },
    "virtualStart": "2026-12-07T20:00:00.000Z",
    "prepared": {
      "buyers": 100,
      "authenticatedTokens": 100,
      "rawFakeCardLabels": 1,
      "offerIds": 100,
      "intents": 100,
      "idempotencyKeys": 100,
      "termDigests": 1,
      "basketDigests": 1
    },
    "instruments": {
      "scopedMethods": 100,
      "customerReferences": 100,
      "setupReferences": 100
    },
    "before": {
      "sessions": 0,
      "reservations": 0,
      "attempts": 0,
      "offers": 100
    },
    "hold": {
      "id": "547f00d3-e929-42b0-8fbc-99b89251c0c6",
      "orderHeldAt": "2026-12-07T20:00:00.000Z",
      "bufferEndsAt": "2026-12-07T20:05:00.000Z",
      "reservationHeldAt": "2026-12-07T20:00:00.000Z",
      "reservationResolvedAt": null,
      "quantity": 1,
      "status": "held",
      "reservationCommitWallAt": "2026-12-03T03:25:51.123Z",
      "orderCommitWallAt": "2026-12-03T03:25:51.123Z"
    },
    "release": {
      "releasedAt": "2026-12-07T20:05:00.000Z",
      "responseDeadlineAt": "2026-12-07T20:35:00.000Z",
      "releaseCommitWallAt": "2026-12-03T03:25:51.832Z"
    },
    "acceptanceHttp": 202,
    "signedFakeEventHttp": 200,
    "capture": {
      "id": "16de7696-fa0e-490b-bc14-1abc04c4f7cb",
      "sellerOrderId": "547f00d3-e929-42b0-8fbc-99b89251c0c6",
      "currency": "USD",
      "postedAt": "2026-12-07T20:05:00.000Z",
      "sameVerifiedObject": true,
      "balance": 0,
      "captureMinor": 2120,
      "payableCreditMinor": -1680,
      "payableOwner": "00000000-0000-4000-8000-000000000501"
    },
    "payable": {
      "id": "a04e24b2-36e5-40a4-a4c1-7e1a34f91ab0",
      "sellerOrderId": "547f00d3-e929-42b0-8fbc-99b89251c0c6",
      "makerId": "00000000-0000-4000-8000-000000000501",
      "status": "pending",
      "currency": "USD",
      "amount": 1680,
      "createdAt": "2026-12-07T20:05:00.000Z",
      "earnedAt": null,
      "eligibleAt": null
    },
    "statement": {
      "sellerOrderId": "547f00d3-e929-42b0-8fbc-99b89251c0c6",
      "payableMinor": 1680,
      "payableStatus": "pending",
      "eligibleAt": null
    },
    "moves": [
      {
        "kind": "batch_add",
        "quantity": 1,
        "reason": "synthetic sandbox seed",
        "sellerOrderId": null,
        "at": "2026-11-19T00:00:00+00:00"
      },
      {
        "kind": "sale_commit",
        "quantity": 1,
        "reason": "verified payment",
        "sellerOrderId": "547f00d3-e929-42b0-8fbc-99b89251c0c6",
        "at": "2026-12-07T20:05:00+00:00"
      }
    ],
    "sale": {
      "sellerOrderId": "547f00d3-e929-42b0-8fbc-99b89251c0c6",
      "quantity": 1,
      "at": "2026-12-07T20:05:00.000Z"
    },
    "constraints": [
      {
        "definition": "CHECK ((held <= on_hand))",
        "validated": true
      },
      {
        "definition": "CHECK ((held >= 0))",
        "validated": true
      },
      {
        "definition": "CHECK ((on_hand >= 0))",
        "validated": true
      }
    ],
    "integrity": {
      "invalidStock": 0,
      "claims": 100,
      "orders": 1,
      "attempts": 1,
      "returnCaptures": 0,
      "committedReservations": 1
    },
    "cleanup": {
      "markerVerified": true,
      "dropResult": "dropped",
      "databaseRowsAfter": 0
    },
    "barrier": {
      "barrierWallAt": "2026-12-03T03:25:50.661Z",
      "lock": {
        "releasedMs": 450.675,
        "durationMs": 450.715
      },
      "peak": 100,
      "issueSpanMs": 0.055999999999999994,
      "poolLimit": 10,
      "admitLimit": 4,
      "maxPoolWait": 90,
      "maxStockWait": 4,
      "maxBlockedByControl": 1,
      "maxAppActive": 6,
      "lastReplyMs": 809.625
    }
  }
]
```

## Appendix C · Reproducible driver

The supported dependencies are those of the pinned checkout. The shell driver starts a dedicated loopback-only PostgreSQL cluster and stops it on exit. Trial databases are allocated, verified and dropped by the repository's existing owner-marker code. To reproduce the preliminary raw-label stop, set its expected raw count to 100 in a scratch copy of the driver. The measured driver checks the observed one raw label and requires all 100 buyer-scoped methods, customer references and setup IDs.

### `run-a09-part1.sh`

SHA-256 `b3fa464779a162dcbdd71b7a69b1ee91afe7402c0138e0c52f61cdfc10b328bc`

```bash
#!/usr/bin/env bash
set -euo pipefail
# Run from the verified repository root. Point PG_BUNDLE to the local PostgreSQL 16/PostGIS bundle.
: "${PG_BUNDLE:?Set PG_BUNDLE to the local PostgreSQL 16/PostGIS bundle}"
: "${A09_EVIDENCE_DIR:?Set A09_EVIDENCE_DIR to an outside-repo scratch directory}"
export LD_LIBRARY_PATH="$PG_BUNDLE/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
bin="$PG_BUNDLE/usr/lib/postgresql/16/bin"
data=$(mktemp -d "$A09_EVIDENCE_DIR/a09-pg.XXXXXX")
"$bin/initdb" -D "$data" --username=sah --auth=trust --no-locale --encoding=UTF8 > "$A09_EVIDENCE_DIR/initdb.log"
"$bin/pg_ctl" -D "$data" -l "$A09_EVIDENCE_DIR/postgres.log" \
  -o "-h 127.0.0.1 -p 5432 -c unix_socket_directories='' -c track_commit_timestamp=on" start
trap '"$bin/pg_ctl" -D "$data" -m fast stop' EXIT
export DATABASE_URL_TEST_ADMIN=postgres://sah@127.0.0.1:5432/postgres
proof_status=0
node --import tsx "$A09_EVIDENCE_DIR/a09-part1.mjs" > "$A09_EVIDENCE_DIR/trials.jsonl" || proof_status=$?
remaining=$("$bin/psql" "$DATABASE_URL_TEST_ADMIN" -At -v ON_ERROR_STOP=1 \
  -c "SELECT count(*) FROM pg_database WHERE left(datname, 9)='sah_test_'")
printf 'Remaining owned trial database rows in isolated cluster: %s\n' "$remaining"
test "$remaining" = 0
exit "$proof_status"
```

### `a09-part1.mjs`

SHA-256 `a86d0737ec7461d5ffe18dc38456d7298596ac32f697dad3326c66292b2ba01f`

```js
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Run from the repository root with Node 24 and the repository's tsx loader.
const require = createRequire(resolve('package.json'));
const pg = require('pg');
const source = (file) => import(pathToFileURL(resolve(file)).href);
const { basketDigest } = await source('packages/domain/src/index.ts');
const { createPool, withTx } = await source('apps/api/src/db/pool.ts');
const { migrate } = await source('apps/api/src/db/migrate.ts');
const { assertRunIdentity } = await source('apps/api/src/ops/truncate.ts');
const { adminUrl, createRunDatabase, dropRunDatabase } = await source('apps/api/test/helpers/run-db.ts');
const { FakeClock } = await source('apps/api/src/platform/clock.ts');
const { ORDER_POLICY } = await source('apps/api/src/policy.ts');
const { settleAdmissions } = await source('apps/api/src/modules/orders/checkout.ts');
const { getAvailability } = await source('apps/api/src/modules/inventory/stock.ts');
const { ACCOUNTS } = await source('apps/api/src/modules/ledger/journals.ts');
const { accept, api, createSandbox, deliverEvent, drain, getOrderAs, preview, setupPayment, tokenFor } =
  await source('apps/api/src/sandbox/driver.ts');
const { CATALOG_IDS: C, SANDBOX_IDS: S, seedWorld } = await source('apps/api/src/sandbox/seed.ts');

const build = '222069895423872487d4d4575545b2490a95be85';
const start = '2026-12-07T20:00:00.000Z'; // America/New_York 15:00 EST
const market = S.markets.pilot;
const maker = S.people.makerA;
const item = C.listings.brownies;
const sellers = [{ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] }];
const admin = new URL(adminUrl());
assert(['127.0.0.1', 'localhost', '[::1]'].includes(admin.hostname) && admin.pathname === '/postgres');
assert(!process.env.RUN_DB_PAUSE_AFTER_CREATE, 'Use the normal owned database allocator');
const privateSecret = () => randomBytes(32).toString('hex');
const stockTuple = ({ onHand, held, available }) => [onHand, held, available];
const one = async (db, sql, params = []) => {
  const { rows } = await db.query(sql, params);
  assert.equal(rows.length, 1);
  return rows[0];
};
const expectReply = ({ status, body }, expected, action) => {
  assert.equal(status, expected, `${action} HTTP status`);
  assert(body, `${action} returned a body`);
  return body;
};

async function submitAtBarrier(sb, clients, run) {
  const pool = sb.deps.pool;
  const locker = new pg.Client({ connectionString: run.url, connectionTimeoutMillis: 5000, statement_timeout: 2000 });
  const observer = new pg.Client({ connectionString: run.url, connectionTimeoutMillis: 5000, statement_timeout: 2000 });
  const barrier = Promise.withResolvers();
  const samples = [];
  let epoch, pending = 0, peak = 0, stopped = false, release, requests, sampler;
  const elapsed = () => Math.round((performance.now() - epoch) * 1000) / 1000;
  try {
    await locker.connect();
    await observer.connect();
    await locker.query("BEGIN; SET LOCAL lock_timeout = '1000ms'");
    await one(locker, 'SELECT id FROM stock_items WHERE listing_id = $1 FOR UPDATE', [item]);
    const { pid } = await one(locker, 'SELECT pg_backend_pid() AS pid');
    const acquired = performance.now();
    requests = clients.map(async ({ body, token, idempotencyKey }) => {
      await barrier.promise;
      const issueMs = elapsed();
      ++pending;
      peak = Math.max(peak, pending);
      try {
        const result = await sb.app.inject({ method: 'POST', url: '/v1/checkouts', payload: body,
          headers: { authorization: `Bearer ${token}`, 'idempotency-key': idempotencyKey } });
        const receivedMs = elapsed();
        assert([201, 202, 409].includes(result.statusCode), 'expected a durable initial receipt');
        assert.equal(result.headers.location, `/v1/checkout-intents/${body.clientIntentId}`);
        assert.equal(result.headers['idempotent-replayed'], 'false');
        const json = result.json();
        const receipt = json.error ?? json;
        assert.equal(receipt.clientIntentId, body.clientIntentId);
        return { issueMs, receivedMs, http: result.statusCode, initial: receipt.status,
          initialCode: receipt.rejected?.[0]?.code ?? null };
      } finally { --pending; }
    });
    const barrierWallAt = new Date().toISOString();
    epoch = performance.now();
    const captureSample = async () => {
      const { active, stockWait, blockedByControl, onHand, held } = await one(observer, `
        SELECT count(*) FILTER (WHERE state='active')::int AS active,
          count(*) FILTER (WHERE wait_event_type='Lock' AND query LIKE 'SELECT id FROM stock_items%')::int AS "stockWait",
          count(*) FILTER (WHERE $1::int = ANY(pg_blocking_pids(pid)))::int AS "blockedByControl",
          (SELECT on_hand FROM stock_items WHERE listing_id=$2) AS "onHand",
          (SELECT held FROM stock_items WHERE listing_id=$2) AS held
        FROM pg_stat_activity WHERE datname=current_database() AND pid NOT IN (pg_backend_pid(), $1::int)`, [pid, item]);
      assert(onHand >= held && held >= 0);
      samples.push([elapsed(), pending, pool.totalCount, pool.idleCount, pool.waitingCount, active, stockWait, blockedByControl, onHand, held]);
    };
    sampler = (async () => {
      while (!stopped) { await captureSample(); await sleep(15); }
    })();
    // Catch immediately in case the independent sampler fails while HTTP promises are still outstanding.
    void sampler.catch(() => {});
    barrier.resolve();
    release = (async () => {
      await sleep(450);
      await locker.query('ROLLBACK');
      return { releasedMs: elapsed(), durationMs: Math.round((performance.now() - acquired) * 1000) / 1000 };
    })();
    const settled = await Promise.allSettled(requests);
    const lock = await release;
    stopped = true;
    await sampler;
    const replies = settled.map((row) => { if (row.status === 'rejected') throw row.reason; return row.value; });
    const max = (column) => Math.max(...samples.map((sample) => sample[column]));
    assert.equal(peak, 100);
    assert(max(4) > 0 && max(6) > 0 && max(7) > 0, 'expected observed pool and controlled stock lock pressure');
    assert(max(2) <= pool.options.max && max(6) <= ORDER_POLICY.admissionConcurrency);
    assert(lock.durationMs < ORDER_POLICY.admitLockTimeoutMs);
    return { replies, barrierWallAt, lock, samples, peak, issueSpanMs: Math.max(...replies.map(r => r.issueMs)) - replies[0].issueMs,
      poolLimit: pool.options.max, admitLimit: ORDER_POLICY.admissionConcurrency, maxPoolWait: max(4),
      maxStockWait: max(6), maxBlockedByControl: max(7), maxAppActive: max(5), lastReplyMs: Math.max(...replies.map(r => r.receivedMs)) };
  } finally {
    stopped = true;
    await release?.catch(() => {});
    await locker.end(); // also releases the lock if setup or scheduled rollback failed
    await sampler?.catch(() => {});
    await observer.end();
    if (requests) await Promise.allSettled(requests);
  }
}

async function trial(index) {
  const run = await createRunDatabase();
  const pool = createPool(run.url);
  let sb, result;
  try {
    await assertRunIdentity(pool, run);
    const applied = await migrate(pool);
    await withTx(pool, seedWorld);
    const versions = await one(pool, `SELECT current_setting('server_version') AS postgres, postgis_lib_version() AS postgis,
      current_setting('max_connections')::int AS "maxConnections", current_setting('track_commit_timestamp') AS "trackCommit"`);
    assert.equal(versions.trackCommit, 'on');
    const baseline = stockTuple(await getAvailability(pool, item));
    assert.deepEqual(baseline, [1, 0, 1]);
    sb = await createSandbox({ pool, clock: new FakeClock(start), config: { APP_ENV: 'test', DATABASE_URL: run.url,
      DEV_TOKEN_SECRET: privateSecret(), HANDOFF_CODE_SECRET: privateSecret(), PAYMENT_PROVIDER: 'fake',
      BUILD_ID: build, CORS_ORIGINS: 'http://localhost:3200' } });
    await sb.app.ready();
    const buyers = Array.from({ length: 100 }, (_, i) => ({ id: randomUUID(), alias: `B${String(i + 1).padStart(3, '0')}` }));
    await pool.query(`INSERT INTO persons (id,display_name,email)
      SELECT id, 'A09 buyer ' || alias, lower(alias) || '@a09.example.test' FROM unnest($1::uuid[],$2::text[]) AS f(id,alias)`,
      [buyers.map(b => b.id), buyers.map(b => b.alias)]);
    const clients = [];
    for (const buyer of buyers) {
      const paymentMethodRef = await setupPayment(sb, buyer.id);
      assert(typeof paymentMethodRef === 'string' && paymentMethodRef.length > 0);
      const { offers, unavailable } = expectReply(await preview(sb, buyer.id, { marketId: market, sellers }), 200, 'Preview');
      assert.deepEqual(unavailable, []);
      assert.equal(offers.length, 1);
      const [offer] = offers;
      assert.equal(offer.makerId, C.makers.a);
      assert.equal(offer.totalMinor, 2120);
      assert.equal(offer.lines.length, 1);
      assert.equal(offer.lines[0].listingId, item);
      assert.equal(offer.lines[0].quantity, 1);
      clients.push({ ...buyer, token: await tokenFor(sb, buyer.id), idempotencyKey: randomUUID(),
        body: { marketId: market, clientIntentId: randomUUID(), paymentMethodRef, basketDigest: basketDigest(offers),
          offers: [{ offerId: offer.offerId, digest: offer.digest }] } });
    }
    const unique = (get) => new Set(clients.map(get)).size;
    const instruments = await one(pool, `SELECT count(*) AS "scopedMethods",
      count(DISTINCT pc.customer_ref) AS "customerReferences",
      count(DISTINCT fs.provider_setup_id) AS "setupReferences"
      FROM unnest($1::uuid[],$2::text[]) AS f(id,ref)
      JOIN payment_customers pc ON pc.person_id=f.id AND pc.provider='fake'
      JOIN payment_methods pm ON pm.person_id=f.id AND pm.payment_method_ref=f.ref
      JOIN fake_payment_setups fs ON fs.person_id=f.id`, [buyers.map(b => b.id), clients.map(c => c.body.paymentMethodRef)]);
    assert.deepEqual(instruments, { scopedMethods: 100, customerReferences: 100, setupReferences: 100 });
    const prepared = { buyers: unique(c => c.id), authenticatedTokens: unique(c => c.token),
      rawFakeCardLabels: unique(c => c.body.paymentMethodRef), offerIds: unique(c => c.body.offers[0].offerId),
      intents: unique(c => c.body.clientIntentId), idempotencyKeys: unique(c => c.idempotencyKey),
      termDigests: unique(c => c.body.offers[0].digest), basketDigests: unique(c => c.body.basketDigest) };
    assert.deepEqual(Object.values(prepared), [100, 100, 1, 100, 100, 100, 1, 1]);
    const before = await one(pool, `SELECT (SELECT count(*) FROM checkout_sessions) AS sessions,
      (SELECT count(*) FROM reservations) AS reservations, (SELECT count(*) FROM payment_attempts) AS attempts,
      (SELECT count(*) FROM checkout_offers) AS offers`);
    assert.deepEqual(before, { sessions: 0, reservations: 0, attempts: 0, offers: 100 });
    assert.deepEqual(stockTuple(await getAvailability(pool, item)), baseline);

    const { replies, ...pressure } = await submitAtBarrier(sb, clients, run);
    await settleAdmissions();
    sb.clock.advance(ORDER_POLICY.admitBackstopMs);
    await drain(sb, { fenced: true });
    const readReceipts = () => Promise.all(clients.map(async ({ id, body }) =>
      expectReply(await api(sb, id, 'GET', `/v1/checkout-intents/${body.clientIntentId}`), 200, 'Authenticated intent')));
    const receipts = await readReceipts();
    const winnerIndex = receipts.findIndex(r => r.orders.length === 1);
    assert(winnerIndex >= 0);
    const won = receipts[winnerIndex].orders[0];
    assert.equal(won.currentStatus, 'held');
    for (const [i, r] of receipts.entries()) {
      assert.equal(r.clientIntentId, clients[i].body.clientIntentId);
      assert(r.status === 'complete' && !r.pendingMakers.length && !r.needsAttention.length);
      assert(r.orders.every(order => order.chargedMinor === 0));
      if (i === winnerIndex) assert.equal(r.rejected.length, 0);
      else assert.deepEqual([r.orders.length, r.rejected.length, r.rejected[0]?.code], [0, 1, 'insufficient_stock']);
    }
    const order = won.sellerOrderId;
    const held = stockTuple(await getAvailability(pool, item));
    assert.deepEqual(held, [1, 1, 0]);
    const hold = await one(pool, `SELECT o.id, o.created_at AS "orderHeldAt", o.buffer_ends_at AS "bufferEndsAt",
      r.created_at AS "reservationHeldAt", r.resolved_at AS "reservationResolvedAt", r.quantity, r.status,
      pg_xact_commit_timestamp(r.xmin) AS "reservationCommitWallAt", pg_xact_commit_timestamp(o.xmin) AS "orderCommitWallAt"
      FROM seller_orders o JOIN reservations r ON r.seller_order_id=o.id WHERE o.id=$1`, [order]);
    assert(hold.reservationCommitWallAt && +hold.reservationCommitWallAt === +hold.orderCommitWallAt);
    assert.deepEqual([hold.status, hold.quantity, hold.reservationResolvedAt], ['held', 1, null]);
    assert(+hold.reservationHeldAt === +hold.orderHeldAt && +hold.orderHeldAt === Date.parse(start));
    assert.equal(+hold.bufferEndsAt - +hold.reservationHeldAt, ORDER_POLICY.bufferMs);
    assert.equal((await getOrderAs(sb, maker, order)).status, 404);

    sb.clock.set(hold.bufferEndsAt.toISOString());
    await drain(sb, { fenced: true });
    const releasedOrder = expectReply(await getOrderAs(sb, maker, order), 200, 'Maker released order');
    assert.equal(releasedOrder.status, 'maker_pending');
    const release = await one(pool, `SELECT e.occurred_at AS "releasedAt", o.response_deadline_at AS "responseDeadlineAt",
      pg_xact_commit_timestamp(o.xmin) AS "releaseCommitWallAt" FROM outbox e JOIN seller_orders o ON o.id=e.aggregate_id
      WHERE o.id=$1 AND e.event_type='order.released_to_maker'`, [order]);
    assert.equal(+release.releasedAt, +hold.bufferEndsAt);
    assert.equal(+release.responseDeadlineAt - +release.releasedAt, ORDER_POLICY.readyManualResponseMs);
    assert(release.releaseCommitWallAt > hold.orderCommitWallAt);

    sb.fake.scriptCharges('processing');
    const acceptReply = await accept(sb, maker, order);
    expectReply(acceptReply, 202, 'Maker acceptance');
    await drain(sb);
    const attempt = await one(pool, `SELECT provider_object_id AS object, status, amount_minor AS amount, provider
      FROM payment_attempts WHERE seller_order_id=$1`, [order]);
    assert(attempt.object && attempt.status === 'processing' && attempt.provider === 'fake' && attempt.amount === 2120);
    assert.deepEqual(await one(pool, `SELECT (SELECT count(*) FROM journals WHERE kind='capture') AS captures,
      (SELECT count(*) FROM payables) AS payables`), { captures: 0, payables: 0 });
    sb.fake.settleCharge(attempt.object, 'succeeded');
    const event = await deliverEvent(sb, 'charge.updated', attempt.object);
    assert.equal(event.status, 200);
    assert.equal(event.body.duplicate, false);
    await drain(sb);

    const final = stockTuple(await getAvailability(pool, item));
    assert.deepEqual(final, [0, 0, 0]);
    const confirmed = expectReply(await getOrderAs(sb, clients[winnerIndex].id, order), 200, 'Winner order');
    assert.deepEqual([confirmed.status, confirmed.paymentStatus, confirmed.totals.totalMinor], ['confirmed', 'succeeded', 2120]);
    assert.deepEqual([sb.fake.chargeCount(), sb.fake.calls.createCharge.length, sb.fake.calls.createRefund.length], [1, 1, 0]);
    const capture = await one(pool, `SELECT j.id, j.seller_order_id AS "sellerOrderId", j.currency, j.posted_at AS "postedAt",
      bool_and(j.provider_ref = $3) AS "sameVerifiedObject", sum(p.amount_minor)::bigint AS balance,
      max(p.amount_minor) FILTER (WHERE p.account=$1) AS "captureMinor",
      max(p.amount_minor) FILTER (WHERE p.account=$2) AS "payableCreditMinor",
      max(p.owner_id::text) FILTER (WHERE p.account=$2) AS "payableOwner"
      FROM journals j JOIN postings p ON p.journal_id=j.id WHERE j.kind='capture' GROUP BY j.id`,
      [ACCOUNTS.processorClearing, ACCOUNTS.makerPayable, attempt.object]);
    assert.deepEqual([capture.sellerOrderId, capture.currency, capture.sameVerifiedObject, capture.balance,
      capture.captureMinor, capture.payableCreditMinor, capture.payableOwner], [order, 'USD', true, 0, 2120, -1680, C.makers.a]);
    const payable = await one(pool, `SELECT id, seller_order_id AS "sellerOrderId", maker_id AS "makerId", status,
      currency, amount_minor AS amount, created_at AS "createdAt", earned_at AS "earnedAt", eligible_at AS "eligibleAt" FROM payables`);
    assert.deepEqual([payable.sellerOrderId, payable.makerId, payable.status, payable.currency, payable.amount,
      payable.earnedAt, payable.eligibleAt], [order, C.makers.a, 'pending', 'USD', 1680, null, null]);
    const statement = expectReply(await api(sb, maker, 'GET', '/v1/maker/statement'), 200, 'Maker statement');
    const [line] = statement.lines.filter(row => row.sellerOrderId === order);
    assert(line && line.payableMinor === 1680 && line.payableStatus === 'pending' && line.eligibleAt === null);
    assert.equal(statement.lines.length, 1);

    const stock = expectReply(await api(sb, maker, 'GET', `/v1/listings/${item}/stock`), 200, 'Maker stock audit');
    const sale = await one(pool, `SELECT seller_order_id AS "sellerOrderId", quantity, at FROM stock_movements WHERE kind='sale_commit'`);
    assert.deepEqual([sale.sellerOrderId, sale.quantity], [order, 1]);
    assert.deepEqual(stockTuple(stock), final);
    assert.deepEqual(stock.movements.map(row => [row.kind, row.quantity]), [['batch_add', 1], ['sale_commit', 1]]);
    const constraints = (await pool.query(`SELECT pg_get_constraintdef(oid) AS definition, convalidated AS validated
      FROM pg_constraint WHERE conrelid='stock_items'::regclass AND contype='c' ORDER BY conname`)).rows;
    assert.deepEqual(constraints.map(row => row.definition).sort(), [
      'CHECK ((held <= on_hand))', 'CHECK ((held >= 0))', 'CHECK ((on_hand >= 0))',
    ].sort());
    assert(constraints.every(row => row.validated));
    const integrity = await one(pool, `SELECT
      (SELECT count(*) FROM stock_items WHERE on_hand<0 OR held<0 OR held>on_hand) AS "invalidStock",
      (SELECT count(*) FROM purchase_claims) AS claims, (SELECT count(*) FROM seller_orders) AS orders,
      (SELECT count(*) FROM payment_attempts) AS attempts, (SELECT count(*) FROM journals WHERE kind='capture_to_return') AS "returnCaptures",
      (SELECT count(*) FROM reservations WHERE status='committed') AS "committedReservations"`);
    assert.deepEqual(integrity, { invalidStock: 0, claims: 100, orders: 1, attempts: 1, returnCaptures: 0, committedReservations: 1 });
    const perIntent = (await pool.query(`SELECT s.client_intent_id AS intent, c.status AS decision, c.outcome->>'code' AS rejection,
        c.decided_at AS "decidedAt", pa.status AS "paymentStatus", COALESCE(pa.amount_minor,0) AS "attemptMinor",
        COALESCE(p.amount_minor,0) AS "payableMinor"
      FROM checkout_sessions s JOIN checkout_children c ON c.session_id=s.id
      LEFT JOIN seller_orders o ON o.id=c.seller_order_id LEFT JOIN payment_attempts pa ON pa.seller_order_id=o.id
      LEFT JOIN payables p ON p.seller_order_id=o.id`)).rows;
    assert.equal(perIntent.length, 100);
    const byIntent = new Map(perIntent.map(row => [row.intent, row]));
    const finalReceipts = await readReceipts();
    const outcomes = clients.map((client, i) => {
      const receipt = finalReceipts[i];
      const intent = client.body.clientIntentId;
      assert.equal(receipt.clientIntentId, intent);
      assert.equal(receipt.status, 'complete');
      const row = byIntent.get(intent);
      assert(row?.decidedAt);
      const chargedMinor = receipt.orders.reduce((sum, entry) => sum + entry.chargedMinor, 0);
      const isWinner = i === winnerIndex;
      assert.deepEqual([row.decision, row.rejection, row.paymentStatus, row.attemptMinor, chargedMinor, row.payableMinor], isWinner
        ? ['admitted', null, 'succeeded', 2120, 2120, 1680] : ['rejected', 'insufficient_stock', null, 0, 0, 0]);
      assert.deepEqual(receipt.rejected.map(r => r.code), isWinner ? [] : ['insufficient_stock']);
      assert.deepEqual(receipt.orders.map(r => [r.currentStatus, r.sellerOrderId]), isWinner ? [['confirmed', order]] : []);
      return { alias: client.alias, intent, ...replies[i], decision: row.rejection ?? 'held_then_confirmed',
        decidedAt: row.decidedAt, order: receipt.orders[0]?.sellerOrderId ?? null, chargedMinor, payableMinor: row.payableMinor };
    });
    result = { trial: index, runId: run.runId, dbName: run.dbName, build, versions, migrations: applied.length,
      virtualStart: start, prepared, instruments, before, pressure, baseline, held, final, winner: clients[winnerIndex].alias,
      hold, release, acceptanceHttp: acceptReply.status, signedFakeEventHttp: event.status, capture, payable,
      statement: { sellerOrderId: line.sellerOrderId, payableMinor: line.payableMinor, payableStatus: line.payableStatus, eligibleAt: line.eligibleAt },
      moves: stock.movements, sale, constraints, integrity, outcomes };
  } finally {
    try { await sb?.app.close(); }
    finally {
      await pool.end();
      const cleanup = await dropRunDatabase(run.dbName, run);
      assert.equal(cleanup, 'dropped');
      const client = new pg.Client({ connectionString: adminUrl(), connectionTimeoutMillis: 5000 });
      await client.connect();
      try {
        const { n } = await one(client, 'SELECT count(*) AS n FROM pg_database WHERE datname=$1', [run.dbName]);
        assert.equal(n, 0);
        if (result) result.cleanup = { markerVerified: true, dropResult: cleanup, databaseRowsAfter: n };
      } finally { await client.end(); }
    }
  }
  return result;
}

for (let index = 1; index <= 3; index++) {
  const result = await trial(index);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
```
