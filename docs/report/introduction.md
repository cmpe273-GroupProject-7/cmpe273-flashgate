# Report section: Abstract, keywords and Introduction (#78)

> **Owner:** everyone; drafted by Juilee. The abstract, the keywords and section I of the IEEE report (#78), written
> to paste into the IEEE conference template, in Overleaf or Word. Edit freely, especially the contribution list for
> your slice. Citation `[i1]` is new: merge it into the report's single reference list (`report.tex` already does).
> The same text in LaTeX is in `introduction.tex`.

## Abstract

Flash sales sell a small, fixed number of seats to a crowd that arrives all at once. Systems built for steady traffic
fail under this load in three ways: they oversell, they serve users in an unfair order, and the burst of retries
overwhelms the database that holds the seats. We present FlashGate, a ticketing system of eleven Node.js
microservices built around a distributed virtual waiting room. Users join a strictly first-in, first-out line kept in
Redis. An admission service lets them through at a rate driven by the booking database's own latency and error
metrics, and gives each one a single-use signed token. Seats are held in PostgreSQL with row locks that concurrent
buyers skip instead of waiting on, so no seat is sold twice. Every state change travels as an event through a
transactional outbox and Kafka to an idempotent payment saga and a read model. In a 5,000-user load test, all 5,000
purchases succeeded with no oversell, users were admitted in exactly the order they joined, and reserve stayed under
36 ms at the 95th percentile. Four failure drills (killing a replica, killing consumers, repeating payments and
abandoning a checkout) each left every user with exactly one correct outcome. On the live AWS deployment, 200 users
arriving at once all bought a seat with no failed request, and with the payment service stopped, all 200 bookings
waited and were confirmed once it was back.

**Keywords:** flash sale, virtual waiting room, admission control, backpressure, microservices, transactional outbox,
saga, idempotency

## I. Introduction

A flash sale offers a small, fixed number of items to a crowd that arrives at the same moment. Concert tickets are the
best-known case. When the presale for one 2022 stadium tour opened, 3.5 million people had pre-registered, and the
ticket site received 3.5 billion system requests, four times its previous peak; parts of the site failed under the
load [i1].

A system built for steady traffic fails a flash sale in three ways:

- **Oversell.** Two buyers both see the same seat as free and both buy it. The race between checking and writing
  shows up only under heavy concurrency, which is exactly when a sale happens.
- **Unfairness.** Without a shared order, whoever retries fastest, often a bot, is served first. With several
  front-end replicas there is not even a single line to be first in.
- **Thundering herd.** Everyone who is turned away retries at once. The retries multiply the load on the part of the
  system least able to absorb it, the database that holds the seats, and a slowdown becomes an outage.

FlashGate separates the crowd from the core. Users join a virtual waiting room: a strictly first-in, first-out line
kept in Redis that any number of stateless ingress replicas can serve. An admission service lets users out of the line
at a rate set by the health of the booking database, and gives each admitted user a signed, single-use token. Only
token holders reach the booking path, where seats are held in PostgreSQL with row locks that concurrent buyers skip
rather than wait on. Every state change then travels as an event, through a transactional outbox and Apache Kafka, to
an idempotent payment saga, a notification service and a read model for browsing.

Our contributions are:

1. a waiting room whose order is strict across all ingress replicas, because one event's sequencer and line live in
   one Redis slot and change in one atomic script (Section III-C);
2. admission control that queues the overflow instead of rejecting it, and adapts its rate to the booking database's
   latency and error metrics (Section III-D);
3. a booking path that cannot oversell and is safe to retry at every step without a distributed transaction
   (Sections III-F and V);
4. an evaluation of the whole system: a 5,000-user flash sale with no oversell and exact admission order, and four
   failure drills that kill or repeat parts of the system during live traffic, and runs against the live AWS
   deployment, one of them with the payment service down (Section VI).

Section II reviews related work. Section III presents the architecture and Section IV how the services were
integrated. Section V gives implementation details, Section VI the evaluation, and Section VII the challenges,
limitations and future work.

## References (new in this section)

[i1] Ticketmaster, "Taylor Swift | The Eras Tour onsale explained," Ticketmaster Business, Nov. 2022. [Online]. Available: https://business.ticketmaster.com/press-release/taylor-swift-the-eras-tour-onsale-explained/
