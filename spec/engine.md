# Engine and adapter

A Host can run Steps, advance World time, schedule Systems and handle its own timers without a Script adapter. In that case there is no Script deadline and pumping does nothing. Sending a Delivery requires an adapter. Without one the Step fails and rolls back, and the Host can run the next Step.

The engine stores timers in the [World file](storage.md). A Host handler registered for a timer's script name receives the timer and decides when to remove it. Otherwise the engine delivers the timer to its owner through the adapter. Without an adapter that Step fails and the timer stays in the World.

The NorthTalk adapter supplies the timer Capability and converts lists of Values to and from the stored argument text. An omitted argument list is stored as `[]`.

The [Step cases](../corpus/steps) specify ordering, Waiting inputs, rollback and Script outcomes.
