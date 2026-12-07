# Report section: Related work (#78)

> **Owner:** everyone; drafted by Juilee. Section II of the IEEE report (#78), written to paste into the IEEE
> conference template, in Overleaf or Word. Citations `[i2]`–`[i7]` are new; it also cites `[r1]`, `[r2]`, `[r4]`,
> `[r5]`, `[r7]` (architecture) and `[j1]`, `[j2]` (booking path). `report.tex` merges them all into one list.
> The same text in LaTeX is in `related-work.tex`.

## II. Related Work

**Virtual waiting rooms.** Commercial waiting rooms sit in front of an unchanged web site, hold visitors in a queue
and let them in at a rate the site's owner sets. Amazon's open-source Virtual Waiting Room on AWS is one example [i2]:
it gives each visitor a queue position, advances a "serving" counter on a schedule or as capacity frees up, and hands
admitted visitors a signed token that the protected site checks. FlashGate uses the same queue-then-token idea but
builds the waiting room into the system. Its order is strict across replicas, its admission rate follows the booking
database's measured health instead of a fixed setting, and its token is bound to one user, one event and one
reservation.

**Overload control.** SEDA [i3] split Internet services into stages with queues between them, and controlled
admission to each stage from its observed response time. Google's site reliability practice [i4] handles overload by
shedding load early, throttling clients and preventing retry storms from cascading between services. A token bucket
[i5] is the usual way to cap a rate while still allowing short bursts. FlashGate's admission service combines these
ideas: a token bucket whose rate is driven by the database's latency and error metrics, in a closed loop like SEDA's.
One difference matters for a sale: a user above the rate waits in line, in order, instead of being rejected and left
to retry.

**Ordering.** Logical clocks give a total order of events across processes without a central coordinator [i6].
FlashGate needs only one order per sale, so it uses a single sequencer per event: a Redis counter that every ingress
replica increments through the same atomic script. This gives up horizontal scale within one sale in exchange for a
simple, strict order (Section III-K).

**Consistency across services.** A saga replaces one long transaction with a sequence of local transactions and
compensating actions [r1]. The transactional outbox writes an event in the same local transaction as the state change
it describes, and a relay publishes it later [r2]; consumers then receive messages at least once and must be
idempotent [r5], [r7]. Clients make retries safe with idempotency keys [j2], which a service can store next to its own
data [i7]. CQRS serves reads from a separate model kept up to date by events [r4]. FlashGate uses all of these, with
one change on the booking path: instead of storing idempotency keys, booking derives the hold and event ids from the
key, so a retry after a crash reaches the same rows (Section V).

**Preventing oversell.** A common design keeps a stock counter in an in-memory store and decrements it atomically. It
is fast, but it is a second source of truth that must be reconciled with the database. Optimistic concurrency control
avoids locks, but under contention it turns conflicts into a burst of retries at the worst moment [r7]. FlashGate
keeps PostgreSQL as the only source of truth and locks seat rows with `SKIP LOCKED` [j1], so concurrent buyers take
different seats instead of queueing behind, or overwriting, each other.

## References (new in this section)

[i2] Amazon Web Services, "Virtual Waiting Room on AWS," AWS Solutions, GitHub repository. [Online]. Available: https://github.com/aws-solutions/virtual-waiting-room-on-aws

[i3] M. Welsh, D. Culler, and E. Brewer, "SEDA: An architecture for well-conditioned, scalable Internet services," in *Proc. 18th ACM Symp. Operating Systems Principles (SOSP)*, 2001, pp. 230–243.

[i4] B. Beyer, C. Jones, J. Petoff, and N. R. Murphy, Eds., *Site Reliability Engineering: How Google Runs Production Systems*. Sebastopol, CA, USA: O'Reilly, 2016.

[i5] J. Turner, "New directions in communications (or which way to the information age?)," *IEEE Commun. Mag.*, vol. 24, no. 10, pp. 8–15, Oct. 1986.

[i6] L. Lamport, "Time, clocks, and the ordering of events in a distributed system," *Commun. ACM*, vol. 21, no. 7, pp. 558–565, Jul. 1978.

[i7] B. Leach, "Implementing Stripe-like idempotency keys in Postgres," brandur.org, Oct. 2017. [Online]. Available: https://brandur.org/idempotency-keys
