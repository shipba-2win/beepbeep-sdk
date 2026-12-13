# In-memory, single-instance server

> Moved: this decision belongs to the server repo (ADR 0006). It's kept here because the SDK's resume behaviour depends on it: a server restart drops every Session.

Sessions, Peers, resume tokens and Round state live in the memory of one server process; there is no database or shared store. Sessions are short-lived (expire after 10 minutes with no connected Peers) and the Round state machine needs every Peer of a Session on the same process, so persistence and horizontal scaling would add cost for no hackathon benefit. A restart drops all Sessions; the SDK's reconnect then fails to resume and the integrator must rejoin.
