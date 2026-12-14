# Report section: Challenges, limitations and future work (#78)

> **Owner:** everyone; drafted by Juilee from sections IV-B, V and VI-H. Section VII of the IEEE report (#78),
> written to paste into the IEEE conference template, in Overleaf or Word. Add what you ran into in your slice.
> No new references. The same text in LaTeX is in `challenges-future-work.tex`.

## VII. Challenges, Limitations and Future Work

### A. Challenges

- **Four people, eleven services, one schedule.** We froze the contracts (an OpenAPI file per HTTP service, a schema
  per Kafka topic, the database schema, the Redis keys and the token format) in the first week, and after that allowed
  only additive changes. Each slice could then be built and tested against the contracts in parallel, and tests that
  compare code with contracts caught drift. The price was settling some design questions, such as what triggers a
  payment and where admission reads its backpressure signal, before anyone had written the code.
- **Crash windows between services.** One purchase crosses several services and databases, and a process can die
  between any two steps. We closed each window by making the next attempt safe rather than by a distributed
  transaction: derived ids on the booking path, the transactional outbox, idempotent consumers and a saga whose state
  lives in the database. Each mechanism was only believable once a drill had killed processes at the wrong moment
  (Section VI-G).
- **Testing concurrency.** The bugs that matter here appear only when requests race, and mocks hide them. The
  services' tests therefore run against real PostgreSQL, Redis and Kafka in CI and fire many requests at once. To show
  that the tests can fail, we removed guards on purpose, such as the seat row locks, the expiry worker's lock and the
  derived ids, and checked that the tests caught each one (Section V).
- **Problems only integration could find.** Every slice passed its own tests, yet the first end-to-end run never
  confirmed a booking, the in-flight cap stalled a load test, single-partition topics left a saga copy idle, and a
  crashed ingress replica caused brief 502s (Section IV-B). Running the whole stack early, with scripted checks and
  drills, is what found them.

### B. Limitations

Section VI-H lists the limits of the evaluation: load generated and served on one laptop, a fixed admission rate, mock
payments and one seat per user. The design has further limits:

- **One Redis slot per sale.** Strict order comes from one sequencer per event, so one sale's waiting room is bounded
  by a single Redis node (Section III-K). Separate sales spread across nodes.
- **One host.** The AWS deployment runs every container on one EC2 instance. The services are stateless or backed by
  replicated stores, but we did not test them on separate hosts.
- **A shared database.** Booking and inventory share one PostgreSQL database, which keeps Pay to one transaction but
  couples their schemas (Section V).
- **Bots.** Sign-in binds each reservation to an email address, and one admission buys at most four seats, but one
  person can still use many addresses. FlashGate has no bot detection, and the live deployment leaves sign-in
  optional at the API (`AUTH_REQUIRED` is off) so that the load test can run with made-up users.
- **Sections are shown, not sold.** The seat map shows sections and price tiers, but a reservation still takes the
  event's next free seats at the event's price (Section V-B).

### C. Future work

- Measure the booking path's maximum throughput by raising the admission rate step by step until database latency
  climbs. The same run would exercise adaptive backpressure under load, which our fixed-rate tests did not.
- Run the 20,000-user target from a separate load-generator machine against the AWS deployment, through the proxy and
  its three ingress replicas, and spread the services across several hosts.
- Replace the mock payment service with a real provider's test mode and its webhooks; drill D3 already shows that
  repeated payment events charge once.
- Add bot resistance beyond sign-in, such as rate limits per payment method or a proof-of-work step when joining.
- Let buyers reserve from a chosen section at its tier's price: a section filter in inventory's hold query and the
  section's price in `booking-created`.
