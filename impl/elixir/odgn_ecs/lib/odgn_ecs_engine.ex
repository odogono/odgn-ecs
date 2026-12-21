defmodule OdgnEcsEngine do
  @moduledoc """
  The engine runs Steps, Systems and timers and tracks World time (ADR 0003).
  An optional `OdgnEcsEngine.Adapter` handles Script Deliveries and Waiting
  inputs. The Host supplies the clock and calls the engine from the one
  process that writes the World (Hero World ADR 0011).

  A Host uses it through four things:

    * `step/3` runs one input as one Step: begin, the input, Pumps until
      the Group is idle, the Waiting inputs it settles, then one `COMMIT`.
    * `advance/2` moves World time on and runs each due timer and System as
      a Step of its own.
    * `next_deadline/1` says when `advance/2` next has work.
    * The `:on_step` hook is called with each Step's output after its
      commit, or with the error that rolled it back.

  ## Inputs

  A Step's input is either a list of `OdgnEcsEngine.Delivery`s, sent in
  order, or a function of an `OdgnEcsEngine.Step` handle, for a Host that
  reads the World between Deliveries, such as stopping at the first Veto.
  What the function returns is the Step's `result`.

  ## Waiting inputs

  A Request or Decision asked with `ask/4` that hasn't been answered once
  the Pumps are idle waits: its continuation runs in the Step that sees its
  Run end. Meanwhile it keeps an `ecs_engine_waiting` row, so a restarted
  Host can tell its actor it was abandoned (`OdgnEcsEngine.Tables.take_waiting/1`).

  ## Failure

  If the input raises or exits, or a listed Delivery can't be sent, the
  whole Step rolls back: nothing is committed, Script work admitted during
  that Step is discarded when the adapter implements `rollback_step/1`,
  `:on_step` gets `{:error, reason}`, and inputs that were already waiting
  carry on. A Script whose Segment fails is not a failed Step: only its
  Segment rolls back. A failed `COMMIT`, a failed rollback cleanup, or a
  rollback after consuming a previously committed Waiting input's reply
  stops the engine and exits the Host's process so it can restart from the
  last commit.

  ## Timers

  The engine stores timers in the World (`OdgnEcsEngine.Timers`). A Host
  using NorthTalk gives Scripts the `timer` Capability by starting the adapter with
  `capabilities: [&OdgnEcsTalk.Timers.capability/1]`.

  ## Order at one World time

  `advance/2` keeps World time, then runs, each as its own Step:

  1. the timers due, earliest first, and oldest first at the same time;
  2. one Step for the adapter if its deadline has arrived or it needs a Pump after commit or rollback;
  3. the Systems due, in the order the Host gave them.

  ## Options for `new/2` and `new/3`

    * `:world_time` - World time to start at, in milliseconds (integer
      `0..8_060_514_454_740`); by default what the World last committed.
      Raises `ArgumentError` for an invalid time before writing.
    * `:systems` - the `OdgnEcs.System`s to run. Each runs with the Step
      handle as its context.
    * `:timers` - `%{script => fun}`: the Host's own timers, by the script
      name it stored them under (`OdgnEcsEngine.Timers.schedule/2`). Each due one is
      given to `fun.(step, timer)` instead of being delivered, and is the
      Host's to remove.
    * `:between` - called after each Pump with no arguments; returns whether
      it sent more work, such as notices a Capability queued.
    * `:output` - called with no arguments inside the Step's transaction,
      just before its `COMMIT`; its value is the output's `:output`, such
      as the Host's outbox.
    * `:on_step` - the hook: `{:ok, output}` after each commit, where
      output is `%{result:, output:, changes:, world_time:}`, or
      `{:error, reason}` after a rollback.
    * `:telemetry` - the event prefix (`[:odgn_ecs_engine]` by default);
      each Step emits `prefix ++ [:step, :stop]`.
    * `:metadata` - a function of a Step's `:output` giving extra telemetry
      metadata.
    * `:fault` - in tests only, `:before_commit` or `:after_commit`: the
      point where a Step kills its process, as a crash would.
  """
  require Logger

  alias OdgnEcsEngine.{Delivery, Step, Tables, Timers}

  # World time 0 as the adapter sees it.
  @epoch ~U[2000-01-01 00:00:00Z]

  defstruct [
    :world,
    :talk,
    # Waiting inputs and the adapter's next deadline, which a Step's handle
    # writes while it runs
    :table,
    world_time: 0,
    systems: [],
    timers: %{},
    between: nil,
    output: nil,
    on_step: nil,
    telemetry: [:odgn_ecs_engine],
    metadata: nil,
    fault: nil,
    # The last Step's change set (`OdgnEcs.take_changes/1`)
    changes: []
  ]

  @type t :: %__MODULE__{}

  @doc """
  Creates the engine in the process that runs its Steps. Pass options
  directly for a World without Scripts, as in `new(world, systems: systems)`.
  For Script Deliveries, pass an adapter struct as in `new(world, talk)`.
  """
  def new(world, adapter_or_opts \\ [])
  def new(world, opts) when is_list(opts), do: new(world, nil, opts)
  def new(world, talk), do: new(world, talk, [])

  @doc """
  Creates the engine and its tables with the given options. The adapter
  is a struct implementing `OdgnEcsEngine.Adapter`, or `nil` without Scripts.
  """
  def new(%OdgnEcs{} = world, talk, opts) when is_struct(talk) or is_nil(talk) do
    world_time =
      if Keyword.has_key?(opts, :world_time) do
        Tables.check_world_time!(Keyword.get(opts, :world_time))
      else
        Tables.check_world_time!(Tables.world_time(world))
      end

    Tables.ensure(world)

    %__MODULE__{
      world: world,
      talk: talk,
      table: :ets.new(__MODULE__, [:ordered_set, :private]),
      world_time: world_time,
      systems: Keyword.get(opts, :systems, []),
      timers: Keyword.get(opts, :timers, %{}),
      between: Keyword.get(opts, :between),
      output: Keyword.get(opts, :output),
      on_step: Keyword.get(opts, :on_step),
      telemetry: Keyword.get(opts, :telemetry, [:odgn_ecs_engine]),
      metadata: Keyword.get(opts, :metadata),
      fault: Keyword.get(opts, :fault)
    }
  end

  @doc "World time, in milliseconds, as the Host last gave it."
  def world_time(%__MODULE__{world_time: ms}), do: ms

  @doc "Whether the engine has stopped after an unrecoverable failure (ADR 0006)."
  def stopped?(%__MODULE__{table: table, world: world}),
    do: OdgnEcs.recovery_required?(world) or :ets.lookup(table, :stopped) != []

  @doc "Reads a committed Step receipt by Idempotency key, or `:not_found`."
  def get_receipt(%__MODULE__{world: world}, key), do: Tables.get_receipt(world, key)
  def get_receipt(%OdgnEcs{} = world, key), do: Tables.get_receipt(world, key)

  @doc "Lists all committed Step receipts in the World, ordered by key ascending."
  def list_receipts(%__MODULE__{world: world}), do: Tables.list_receipts(world)
  def list_receipts(%OdgnEcs{} = world), do: Tables.list_receipts(world)

  @doc "Explicitly prunes committed Step receipts from the World."
  def prune_receipts(target, opts \\ [])
  def prune_receipts(%__MODULE__{world: world}, opts), do: Tables.prune_receipts(world, opts)
  def prune_receipts(%OdgnEcs{} = world, opts), do: Tables.prune_receipts(world, opts)

  defp ensure_running!(%__MODULE__{table: table, world: world}) do
    if OdgnEcs.recovery_required?(world), do: exit({:engine_stopped, :recovery_required})

    case :ets.lookup(table, :stopped) do
      [{:stopped, reason}] -> exit({:engine_stopped, reason})
      [] -> :ok
    end
  end

  defp mark_stopped!(%__MODULE__{table: table}, reason) do
    :ets.insert(table, {:stopped, reason})
    :ok
  end

  # ---------------------------------------------------------------------
  # Steps
  # ---------------------------------------------------------------------

  @doc """
  Runs `input` as one Step. Option `:at` moves World time to that many
  milliseconds (integer `0..8_060_514_454_740`, raising `ArgumentError`
  otherwise before writing) first, without running what is due. Option
  `:idempotency_key` deduplicates retries against committed Step receipts in
  this World, with an optional JSON-compatible `:receipt_result` (value or
  1-arity function of the Step's return value). Returns `{{:ok, output}, engine}`
  or `{{:error, reason}, engine}`.
  """
  def step(%__MODULE__{} = engine, input, opts \\ []) do
    OdgnEcs.during_execution(engine.world, fn -> guarded_step(engine, input, opts) end)
  end

  defp guarded_step(engine, input, opts) do
    ensure_running!(engine)

    case Keyword.get(opts, :at) do
      nil -> :ok
      ms -> Tables.check_world_time!(ms)
    end

    case Keyword.get(opts, :idempotency_key) do
      nil ->
        run_step(engine, input, opts, nil)

      key ->
        case Tables.check_idempotency_key(key) do
          :ok ->
            run_step(engine, input, opts, key)

          {:error, reason} ->
            hook(engine, {:error, reason})
            {{:error, reason}, engine}
        end
    end
  end

  defp run_step(engine, input, opts, key) do
    world = engine.world
    started = System.monotonic_time()
    :ok = OdgnEcs.begin(world)

    case check_existing_receipt(world, key) do
      {:ok, receipt} ->
        :ok = OdgnEcs.rollback(world)

        output = %{
          result: if(receipt.has_result, do: receipt.result, else: nil),
          output: nil,
          changes: [],
          world_time: receipt.world_time,
          deduplicated: true,
          receipt: receipt
        }

        {{:ok, output}, engine}

      {:error, reason} ->
        :ok = OdgnEcs.rollback(world)
        OdgnEcs.discard_changes(world)
        Logger.error("Step failed and rolled back: #{inspect(reason)}", event: :step_failed)
        hook(engine, {:error, reason})
        {{:error, reason}, engine}

      :not_found ->
        engine =
          case opts[:at] do
            nil -> engine
            ms -> %{engine | world_time: ms}
          end

        step = handle(engine)
        OdgnEcs.Recording.boundary(world, {:step, step.now})
        before = waiting(engine)
        before_deadline = stored_deadline(engine)
        :ets.delete(engine.table, :consumed_waiting)
        :ets.delete(engine.table, :step_open)

        case run(engine, step, input, key, opts) do
          {:ok, result, output, receipt} ->
            fault(engine, :before_commit)
            commit!(engine, world)
            commit_step(engine)
            changes = OdgnEcs.take_changes(world)

            :telemetry.execute(
              engine.telemetry ++ [:step, :stop],
              %{duration: System.monotonic_time() - started},
              Map.merge(
                %{changes: length(changes)},
                if(engine.metadata, do: engine.metadata.(output), else: %{})
              )
            )

            fault(engine, :after_commit)

            base = %{
              result: result,
              output: output,
              changes: changes,
              world_time: engine.world_time
            }

            out =
              if receipt do
                Map.merge(base, %{deduplicated: false, receipt: receipt})
              else
                base
              end

            hook(engine, {:ok, out})
            {{:ok, out}, %{engine | changes: changes}}

          {:error, reason} ->
            consumed_waiting? = :ets.lookup(engine.table, :consumed_waiting) != []
            step_open? = :ets.lookup(engine.table, :step_open) != []

            if consumed_waiting? do
              # The adapter already released the reply to a previously committed
              # Waiting input and cannot rewind it (ADR 0006). Mark stopped before
              # cleanup so a rollback/discard failure cannot leave the engine running.
              mark_stopped!(engine, reason)
            end

            :ok = OdgnEcs.rollback(world)
            OdgnEcs.discard_changes(world)

            if consumed_waiting? do
              exit({:engine_stopped, reason})
            end

            rollback_step!(engine, step_open?, before_deadline)
            restore_waiting(engine, before)
            Logger.error("Step failed and rolled back: #{inspect(reason)}", event: :step_failed)
            hook(engine, {:error, reason})
            {{:error, reason}, engine}
        end
    end
  end

  defp check_existing_receipt(_world, nil), do: :not_found

  defp check_existing_receipt(world, key) do
    try do
      case Tables.get_receipt(world, key) do
        {:ok, receipt} -> {:ok, receipt}
        :not_found -> :not_found
        {:error, reason} -> {:error, reason}
      end
    rescue
      e -> {:error, e}
    catch
      :exit, reason -> {:error, {:exit, reason}}
      :throw, value -> {:error, {:throw, value}}
    end
  end

  defp run(engine, step, input, key, opts) do
    try do
      # Changes made since the last Step, outside one, are not this Step's
      OdgnEcs.discard_changes(engine.world)
      Tables.put_world_time(engine.world, engine.world_time)
      begin_step(engine)
      :ets.insert(engine.table, {:step_open, true})

      with {:ok, result} <- run_input(step, input) do
        pump(step)
        settle_waiting(step)
        Tables.put_world_time(engine.world, engine.world_time)
        output = if engine.output, do: engine.output.()

        case build_and_store_receipt(engine.world, key, engine.world_time, result, opts) do
          {:ok, receipt} -> {:ok, result, output, receipt}
          {:error, reason} -> {:error, reason}
        end
      end
    rescue
      e -> {:error, e}
    catch
      :exit, reason -> {:error, {:exit, reason}}
      :throw, value -> {:error, {:throw, value}}
    end
  end

  defp build_and_store_receipt(_world, nil, _world_time, _result, _opts), do: {:ok, nil}

  defp build_and_store_receipt(world, key, world_time, result, opts) do
    if Keyword.has_key?(opts, :receipt_result) do
      raw =
        case Keyword.get(opts, :receipt_result) do
          fun when is_function(fun, 1) -> fun.(result)
          val -> val
        end

      with :ok <- OdgnEcs.validate_json_value(raw) do
        receipt = %{key: key, world_time: world_time, has_result: true, result: raw}
        :ok = Tables.put_receipt(world, receipt)
        {:ok, receipt}
      end
    else
      receipt = %{key: key, world_time: world_time, has_result: false}
      :ok = Tables.put_receipt(world, receipt)
      {:ok, receipt}
    end
  end

  defp run_input(step, deliveries) when is_list(deliveries) do
    Enum.reduce_while(deliveries, {:ok, :ok}, fn delivery, acc ->
      case deliver(step, delivery) do
        {:ok, _} -> {:cont, acc}
        :ok -> {:cont, acc}
        {:error, reason} -> {:halt, {:error, {:delivery, delivery, reason}}}
      end
    end)
  end

  defp run_input(step, input) when is_function(input, 1), do: {:ok, input.(step)}

  defp handle(engine) do
    %Step{
      world: engine.world,
      talk: engine.talk,
      now: engine.world_time,
      table: engine.table,
      between: engine.between
    }
  end

  defp hook(%{on_step: nil}, _), do: :ok
  defp hook(%{on_step: on_step}, result), do: on_step.(result)

  defp commit!(engine, world) do
    result =
      try do
        OdgnEcs.commit(world)
      rescue
        e ->
          mark_stopped!(engine, e)
          reraise e, __STACKTRACE__
      catch
        :exit, reason ->
          mark_stopped!(engine, {:exit, reason})
          exit(reason)

        :throw, value ->
          mark_stopped!(engine, {:throw, value})
          throw(value)
      end

    case result do
      :ok ->
        :ok

      {:error, reason} ->
        mark_stopped!(engine, reason)

        Logger.error("World commit failed, restarting from the last commit: #{inspect(reason)}",
          event: :commit_failed
        )

        :telemetry.execute([:odgn_ecs_engine, :commit, :error], %{count: 1}, %{reason: reason})
        exit({:commit_failed, reason})
    end
  end

  defp fault(%{fault: point}, point), do: Process.exit(self(), :kill)
  defp fault(_, _), do: :ok

  # ---------------------------------------------------------------------
  # Deliveries
  # ---------------------------------------------------------------------

  @doc """
  Sends a Delivery in the current Step. Returns `{:ok, id}` for a plain
  Delivery, `{:ok, pending}` for a Request or Decision, or `{:error, reason}`.
  A Request is Pumped once as it is sent.
  """
  def deliver(%Step{talk: nil}, %Delivery{}),
    do: raise(ArgumentError, "Delivery requires an adapter")

  def deliver(%Step{talk: %adapter{} = talk, now: now}, %Delivery{} = d) do
    opts = [host: d.host]

    case {d.asks, d.to} do
      {:deliver, {:service, _}} ->
        raise ArgumentError, "A Service Script can only be asked: #{inspect(d)}"

      {:deliver, eid} ->
        adapter.deliver(talk, eid, d.message, d.args, opts)

      {:request, {:service, name}} ->
        adapter.request_service(talk, name, d.message, d.args, instant(now), opts)

      {:request, eid} ->
        adapter.request(talk, eid, d.message, d.args, instant(now), opts)

      {:decide, {:service, name}} ->
        adapter.decide_service(talk, name, d.message, d.args, opts)

      {:decide, eid} ->
        adapter.decide(talk, eid, d.message, d.args, opts)
    end
  end

  @doc """
  Asks a Request or Decision, Pumps until idle, and calls `k.(step,
  outcome)` with the adapter's answer now, returning what `k` returns, or,
  if its Run is still waiting, returns `:waiting` and calls `k` in the Step
  that sees the Run end, with that Step's handle. `waiting` is
  `%{actor: eid | nil, input: text}`, what a restart reports abandoned.
  """
  def ask(%Step{} = step, %Delivery{asks: asks} = d, waiting, k)
      when asks in [:request, :decide] do
    {:ok, pending} = deliver(step, d)
    pump(step)

    case step.talk.__struct__.outcome(pending) do
      :waiting ->
        :ets.insert(
          step.table,
          {{:waiting, System.unique_integer([:monotonic])},
           %{pending: pending, actor: waiting[:actor], input: waiting.input, then: k, row: nil}}
        )

        :waiting

      outcome ->
        k.(step, outcome)
    end
  end

  @doc """
  Pumps until the Group is idle, calling the `:between` hook after each
  Pump, and notes when the adapter next needs pumping. Without
  an adapter this does nothing.
  """
  def pump(%Step{talk: nil}), do: :ok

  def pump(%Step{talk: %adapter{} = talk, now: now} = step) do
    between = step.between || fn -> false end
    {:ok, next} = adapter.pump_until_idle(talk, instant(now), between: between)
    put_deadline(step.table, next)
    :ok
  end

  defp put_deadline(table, next) do
    # Round up: a fractional deadline can only resume at the next whole millisecond
    :ets.insert(
      table,
      {:deadline, next && ceil_ms(DateTime.diff(next, @epoch, :microsecond))}
    )
  end

  defp begin_step(%{talk: %adapter{} = talk}) do
    if function_exported?(adapter, :begin_step, 1), do: :ok = adapter.begin_step(talk), else: :ok
  end

  defp begin_step(_engine), do: :ok

  defp commit_step(%{talk: %adapter{} = talk}) do
    if function_exported?(adapter, :commit_step, 1),
      do: :ok = adapter.commit_step(talk),
      else: :ok
  end

  defp commit_step(_engine), do: :ok

  defp rollback_step!(%{talk: %adapter{} = talk, table: table} = engine, true, before_deadline) do
    if function_exported?(adapter, :rollback_step, 1) do
      result =
        try do
          adapter.rollback_step(talk)
        rescue
          e ->
            mark_stopped!(engine, e)
            reraise e, __STACKTRACE__
        catch
          :exit, reason ->
            mark_stopped!(engine, {:exit, reason})
            exit(reason)

          :throw, value ->
            mark_stopped!(engine, {:throw, value})
            throw(value)
        end

      case result do
        {:ok, next} ->
          put_deadline(table, next)

        :unchanged ->
          :ets.insert(table, {:deadline, before_deadline})

        {:error, reason} ->
          mark_stopped!(engine, reason)
          exit({:engine_stopped, reason})
      end
    end

    :ok
  end

  defp rollback_step!(_engine, _step_open?, _before_deadline), do: :ok

  defp waiting(%{table: table}), do: :ets.match_object(table, {{:waiting, :_}, :_})

  # Every input still waiting whose Run has now ended gets its outcome, in
  # this Step; any still waiting keeps or gains its row. Inputs that start
  # waiting in a continuation are seen by the next Step.
  defp settle_waiting(%Step{table: table, world: world} = step) do
    for {key, w} <- :ets.match_object(table, {{:waiting, :_}, :_}) do
      case step.talk.__struct__.outcome(w.pending) do
        :waiting ->
          if w.row == nil,
            do:
              :ets.insert(
                table,
                {key, %{w | row: Tables.insert_waiting(world, w.actor, w.input)}}
              )

        outcome ->
          if w.row do
            :ets.insert(table, {:consumed_waiting, true})
            Tables.delete_waiting(world, w.row)
          end

          :ets.delete(table, key)
          w.then.(step, outcome)
      end
    end

    # Persist any Waiting inputs added by continuations before commit
    for {key, %{row: nil} = w} <- :ets.match_object(table, {{:waiting, :_}, :_}) do
      :ets.insert(table, {key, %{w | row: Tables.insert_waiting(world, w.actor, w.input)}})
    end

    :ok
  end

  # After a recoverable rollback the inputs waiting before the Step carry on,
  # and any that started waiting in it are dropped with its work.
  defp restore_waiting(%{table: table, talk: talk}, before) do
    keys = MapSet.new(before, &elem(&1, 0))

    for {key, w} <- waiting(%{table: table}), not MapSet.member?(keys, key) do
      talk.__struct__.abandon(w.pending)
      :ets.delete(table, key)
    end

    # rows written in the Step rolled back with it, so each keeps the row
    # it had before
    for {key, _w} = entry <- before do
      if :ets.lookup(table, key) != [], do: :ets.insert(table, entry)
    end

    :ok
  end

  # ---------------------------------------------------------------------
  # World time
  # ---------------------------------------------------------------------

  @doc """
  Moves World time to `world_time` milliseconds (integer `0..8_060_514_454_740`,
  raising `ArgumentError` otherwise before writing) and runs what is due, each
  as its own Step, in the order the module doc gives. World time is kept
  even when nothing is due, so a restart resumes close to where it stopped.
  """
  def advance(%__MODULE__{} = engine, world_time) do
    ensure_running!(engine)
    Tables.check_world_time!(world_time)
    engine = %{engine | world_time: world_time}
    Tables.put_world_time(engine.world, world_time)

    engine =
      engine.world
      |> Timers.due(instant_us(world_time))
      |> Enum.reduce(engine, fn timer, engine ->
        # Skip any timer cancelled, replaced or owner-deleted by an earlier
        # Step in this advance, even if its rowid would otherwise be reused
        if Timers.exists?(engine.world, timer["id"]) do
          elem(step(engine, &fire(&1, timer, engine.timers)), 1)
        else
          engine
        end
      end)

    engine =
      case deadline(engine) do
        at when is_integer(at) and at <= world_time -> elem(step(engine, fn _ -> :ok end), 1)
        _ -> engine
      end

    engine.world
    |> OdgnEcs.System.due(engine.systems, world_time)
    |> Enum.reduce(engine, fn system, engine ->
      elem(step(engine, &OdgnEcs.System.run_scheduled(&1.world, system, &1.now, &1)), 1)
    end)
  end

  defp fire(step, %{"script" => script} = timer, handlers) do
    case handlers do
      %{^script => handler} -> handler.(step, timer)
      _ -> Timers.fire(step.talk, timer)
    end
  end

  defp deadline(%{talk: %adapter{} = talk} = engine) do
    if function_exported?(adapter, :needs_pump?, 1) and adapter.needs_pump?(talk),
      do: engine.world_time,
      else: stored_deadline(engine)
  end

  defp deadline(engine), do: stored_deadline(engine)

  defp stored_deadline(%{table: table}) do
    case :ets.lookup(table, :deadline) do
      [{_, at}] -> at
      [] -> nil
    end
  end

  @doc """
  The earliest World time, in milliseconds, at which `advance/2` has work:
  a timer, the adapter's deadline or a System. `nil` when nothing is waiting
  on time.
  """
  def next_deadline(%__MODULE__{} = engine) do
    timer =
      case Timers.next_at(engine.world) do
        nil -> nil
        us -> ceil_ms(us - instant_us(0))
      end

    [timer, deadline(engine), OdgnEcs.System.next_due(engine.world, engine.systems)]
    |> Enum.reject(&is_nil/1)
    |> Enum.min(fn -> nil end)
  end

  # Exact signed ceiling: `div/2` truncates toward zero, so only a positive
  # remainder needs rounding up
  defp ceil_ms(us) when rem(us, 1000) > 0, do: div(us, 1000) + 1
  defp ceil_ms(us), do: div(us, 1000)

  @doc "World time `ms` as a DateTime for the adapter."
  def instant(ms), do: DateTime.add(@epoch, ms, :millisecond)

  @doc "World time `ms` as microseconds since the Unix epoch, as timers keep it."
  def instant_us(ms), do: DateTime.to_unix(instant(ms), :microsecond)
end
