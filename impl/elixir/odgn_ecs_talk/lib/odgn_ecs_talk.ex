defmodule OdgnEcsTalk do
  @moduledoc """
  A NorthTalk Host Adapter for an `odgn_ecs` World: one Script Group per
  World, entities as Host Objects of the `entity` Object Kind, atoms with
  Scripts on their Message Path, and the `world` and `clock` Capabilities.
  The engine stores timers. A Host adds `&OdgnEcsTalk.Timers.capability/1`
  through `:capabilities`.

  The caller drives it: `pump/2` with a Clock reading, inside its own
  transaction, as Mua's World process does (Hero World ADR 0015). Callbacks run in
  NorthTalk's Tasks while the caller is blocked in a Pump, and use the
  World's connection directly.

  - **Handles:** each entity's Host Object, made by `start/2` for every entity
    and by `handle/2` for one made later. Callbacks can't make Objects, so an
    entity made during play needs `handle/2` before a Script can reach it.
    Every component is a read-only property: its data, or Nothing. A
    reference field (an `:eid` column) holds the entity's Handle, or Nothing
    when it has none, so `the in of the location of x is y` compares Handles.
    `world`'s `resolve` still turns a bare id into a Handle. Elements
    are the entities whose Location field holds the entity, in id order,
    named by the naming field.
  - **Message Path:** an unhandled message climbs the scripted atoms of the
    entity's Lineage, linearized (`OdgnEcsTalk.MessagePath`). A Host Object
    has one parent, so an atom that sits on several paths with different
    atoms above it gets a Host Object for each, owning a copy of its Script
    named `atom@path`. Copies don't share Script Variables.
  - **`world`:** `change`, `remove`, `moveTo`, `destroy` and `show` are
    Segment-bound: each Segment is a Store savepoint, so a Segment that rolls
    back leaves no trace. `destroy` deletes the entity and every component it
    has, and refuses one that another entity's `:restrict` Reference names,
    such as the Location of something inside it. Its Handle stays, so a
    rollback that brings the entity back finds it again; until then it reads
    as gone. `show` calls the `:on_show` option (which shares the Segment's
    savepoint when it writes to the Store). `find`, `resolve` and `named` are
    read-only; `named` finds an entity by its Definition name. Other
    Store-backed Capabilities (such as `OdgnEcsTalk.Timers`) can join the
    same Segment Coordinator via `talk.segment_coordinator`.
  - **`clock`:** `now`, the Pump's Clock reading.
  - **Deliveries:** `deliver`, `request` and `decide` (and their Service
    forms) take a `:host` option, a term of the Host's own that a Capability
    reads back with `delivery/2` while the Delivery's Runs go on. The adapter
    forgets a Delivery once NorthTalk's `causal work` report shows its work
    has ended: no live Runs and no queued messages.
  """

  @behaviour OdgnEcsEngine.Adapter

  alias NorthTalk.{Capability, Object, ObjectKind}
  alias OdgnEcs.{Column, Component}
  alias OdgnEcsTalk.{MessagePath, RunBudgetError, Values}

  defstruct [
    :owns_owner,
    :owner,
    :group,
    :world,
    :table,
    :entity_kind,
    :atom_kind,
    :grants,
    :limits,
    :location,
    :naming,
    :segment_coordinator,
    :world_access,
    :on_report
  ]

  alias OdgnEcsTalk.Builtins
  @entity Builtins.entity()
  @atom Builtins.atom()
  @world_read_ops ["find", "named", "resolve"]
  @max_safe_int 9_007_199_254_740_991

  @type world_access :: :full | :read_only | :none
  @type t :: %__MODULE__{}
  @type loaded_script :: %{
          script: String.t(),
          owner:
            %{kind: :atom | :service, name: String.t()}
            | %{kind: :entity, id: OdgnEcs.eid(), lifetime: String.t()}
        }
  @type active_run :: %{
          id: String.t(),
          script: String.t(),
          status: String.t(),
          target: {String.t(), String.t()} | nil,
          receiver: OdgnEcs.Inspect.identity() | nil,
          service: String.t() | nil
        }

  @doc """
  The components the adapter needs the World to define: `location`, unless
  the `:location` option names another.
  """
  def components do
    [%Component{name: "location", play_state: true, columns: [%Column{name: "in", type: :eid}]}]
  end

  @doc """
  Starts the adapter over `world`, making a Handle for every entity.

  Options:

    * `:owner` - a NorthTalk owner; one in manual drive is started if none.
    * `:name` - the Group's name, `"world"` by default.
    * `:location` - `{component, field}` holding an entity's Location,
      `{"location", "in"}` by default.
    * `:naming` - `{component, path}` naming an Element,
      `{"meta", ["props", "id"]}` by default.
    * `:on_show` - called as `fun.(eid, text)` for `show actor, text`, inside
      the caller's transaction.
    * `:on_report` - called as `fun.(report)` for each NorthTalk Report
      produced by adapter Pumps, reloads and Step rollbacks.
    * `:world_access` - built-in `world` Capability policy: `:full` (default),
      `:read_only` (`find`, `named`, `resolve`), or `:none`.
    * `:grants` - extra Grants for every Script, by name.
    * `:limits` - limits for every Script.
    * `:capabilities` - functions of the started adapter, each returning a
      `NorthTalk.Capability` that every Script is granted under its name.
      Their callbacks may call `delivery/2` with the adapter.
  """
  @spec start(OdgnEcs.t(), keyword()) :: {:ok, t()}
  def start(%OdgnEcs{} = world, opts \\ []) do
    world_access = Keyword.get(opts, :world_access, :full)

    unless world_access in Builtins.world_access() do
      raise ArgumentError, "Invalid world_access: #{inspect(world_access)}"
    end

    owner =
      opts[:owner] ||
        elem(NorthTalk.start_link(drive: :manual, fuel_slice: 0), 1)

    table = :ets.new(:odgn_ecs_talk, [:set, :public])
    :ets.insert(table, [{:allocation_floor, 0}, {:in_pump, 0}, {:active_segments, 0}])

    talk = %__MODULE__{
      owner: owner,
      owns_owner: is_nil(opts[:owner]),
      world: world,
      table: table,
      location: Keyword.get(opts, :location, {"location", "in"}),
      naming: Keyword.get(opts, :naming, {"meta", ["props", "id"]}),
      limits: Keyword.get(opts, :limits, []),
      world_access: world_access,
      on_report: opts[:on_report],
      segment_coordinator: fn phase, effect -> segment(world, table, phase, effect.segment) end
    }

    group = NorthTalk.new_group!(owner, Keyword.get(opts, :name, "world"), [])

    talk = %{
      talk
      | group: group,
        entity_kind: entity_kind(talk, group),
        atom_kind: ObjectKind.new(@atom)
    }

    :ok = NorthTalk.define_object_kind!(owner, talk.atom_kind)
    :ok = NorthTalk.define_object_kind!(owner, talk.entity_kind)

    :ok =
      NorthTalk.define_capability!(
        owner,
        world_capability(talk, Keyword.get(opts, :on_show, fn _, _ -> :ok end))
      )

    :ok = NorthTalk.define_capability!(owner, clock_capability())

    hosts =
      for build <- Keyword.get(opts, :capabilities, []), into: %{} do
        %Capability{name: name} = capability = build.(talk)
        :ok = NorthTalk.define_capability!(owner, capability)
        {name, NorthTalk.grant!(owner, name)}
      end

    default_world =
      case world_access do
        :full -> %{"world" => NorthTalk.grant!(owner, "world")}
        :read_only -> %{"world" => NorthTalk.grant!(owner, "world", ops: @world_read_ops)}
        :none -> %{}
      end

    grants =
      Map.merge(%{"clock" => NorthTalk.grant!(owner, "clock")}, default_world)
      |> Map.merge(hosts)
      |> Map.merge(Keyword.get(opts, :grants, %{}))

    talk = %{talk | grants: grants}

    :ok =
      OdgnEcs.on_entity_change(world, owner, talk.table, fn event, outer? ->
        if :ets.info(talk.table, :owner) != :undefined, do: entity_change(talk, event, outer?)
      end)

    for eid <- OdgnEcs.query(world) do
      remember(talk, eid)
      handle(talk, eid)
    end

    {:ok, talk}
  end

  @doc """
  Executes `fun` under a shared Run budget (`:fuel` and/or `:host_sends`).
  All Pumps and Host sends (including re-entrant Capability sends) share this
  budget, and any Run fault or budget exhaustion unwinds preempted Segments,
  latches the adapter stopped, and returns `{:error, %OdgnEcsTalk.RunBudgetError{}}`.
  """
  @spec with_budget(t(), keyword() | map(), (-> result)) :: result | {:error, term()}
        when result: var
  def with_budget(%__MODULE__{} = talk, limits, fun) when is_function(fun, 0) do
    with :ok <- check_not_stopped(talk) do
      budget = new_budget!(limits)
      stack = current_budget_stack(talk)
      :ets.insert(talk.table, {:budget_stack, [budget | stack]})

      try do
        fun.()
      after
        case current_budget_stack(talk) do
          [_ | rest] -> :ets.insert(talk.table, {:budget_stack, rest})
          [] -> :ok
        end
      end
    end
  end

  defp new_budget!(limits) when is_list(limits) or is_map(limits) do
    map = Enum.into(limits, %{})
    fuel = Map.get(map, :fuel)
    host_sends = Map.get(map, :host_sends)

    if fuel != nil and not (is_integer(fuel) and fuel >= 1 and fuel <= @max_safe_int) do
      raise ArgumentError,
            "Invalid Run budget :fuel limit: #{inspect(fuel)} (must be a positive safe integer)"
    end

    if host_sends != nil and
         not (is_integer(host_sends) and host_sends >= 0 and host_sends <= @max_safe_int) do
      raise ArgumentError,
            "Invalid Run budget :host_sends limit: #{inspect(host_sends)} (must be a non-negative safe integer)"
    end

    %{
      fuel: fuel,
      fuel_used: 0,
      host_sends: host_sends,
      host_sends_used: 0,
      last_message: nil,
      pending_fault: nil,
      recent_sends: [],
      roots: MapSet.new(),
      scripts_ran: []
    }
  end

  defp current_budget_stack(talk) do
    :ets.lookup_element(talk.table, :budget_stack, 2, [])
  end

  defp budget_fuel_cap(stack) do
    Enum.reduce(stack, nil, fn b, acc ->
      case b.fuel do
        nil -> acc
        limit -> min_cap(acc, limit - b.fuel_used)
      end
    end)
  end

  defp min_cap(nil, rem), do: rem
  defp min_cap(acc, rem), do: min(acc, rem)

  defp record_budget_fuel(talk, used) do
    updated = Enum.map(current_budget_stack(talk), &%{&1 | fuel_used: &1.fuel_used + used})
    :ets.insert(talk.table, {:budget_stack, updated})
    updated
  end

  defp record_budget_root(talk, id) do
    case current_budget_stack(talk) do
      [] ->
        :ok

      stack ->
        updated = Enum.map(stack, &%{&1 | roots: MapSet.put(&1.roots, id)})
        :ets.insert(talk.table, {:budget_stack, updated})
        :ok
    end
  end

  defp record_budget_scripts(talk, reports) do
    scripts =
      for %{"script" => s} <- reports, is_binary(s), do: s

    if scripts == [] do
      current_budget_stack(talk)
    else
      updated =
        Enum.map(current_budget_stack(talk), fn b ->
          merged =
            Enum.reduce(scripts, b.scripts_ran, fn s, acc ->
              if s in acc, do: acc, else: acc ++ [s]
            end)

          %{b | scripts_ran: merged}
        end)

      :ets.insert(talk.table, {:budget_stack, updated})
      updated
    end
  end

  defp collect_report_roots(talk, reports) do
    for report <- reports do
      for key <- ["rootDelivery", "delivery", "broadcast"] do
        case report[key] do
          id when is_binary(id) -> record_budget_root(talk, id)
          _ -> :ok
        end
      end
    end

    :ok
  end

  defp delivery_message(talk, id) when is_binary(id) do
    :ets.lookup_element(talk.table, {:delivery_message, id}, 2, nil)
  end

  defp delivery_message(_talk, _id), do: nil

  defp make_budget_error(talk, budget, reason, extra) do
    delivery = Keyword.get(extra, :delivery)

    msg_name =
      Keyword.get(extra, :message_name) ||
        delivery_message(talk, delivery) ||
        budget.last_message

    RunBudgetError.new(
      Keyword.merge(
        [
          reason: reason,
          message_name: msg_name,
          scripts_ran: budget.scripts_ran,
          recent_sends: budget.recent_sends,
          fuel_used: budget.fuel_used
        ],
        Keyword.put(extra, :message_name, msg_name)
      )
    )
  end

  defp charge_host_sends(talk, count, labels, last_message) do
    case current_budget_stack(talk) do
      [] ->
        :ok

      [top | _] = stack ->
        exceeded =
          Enum.find(stack, fn b ->
            b.host_sends != nil and b.host_sends_used + count > b.host_sends
          end)

        if exceeded do
          detail =
            "host_sends limit #{exceeded.host_sends} exceeded (#{exceeded.host_sends_used} + #{count})"

          pending = {:budget_host_sends_exhausted, detail, last_message}
          updated = [%{top | pending_fault: pending} | tl(stack)]
          :ets.insert(talk.table, {:budget_stack, updated})

          err =
            make_budget_error(talk, top, :budget_host_sends_exhausted,
              message_name: last_message,
              detail: detail
            )

          stop(talk, err.reason)
          {:error, err}
        else
          updated =
            Enum.map(stack, fn b ->
              %{
                b
                | host_sends_used: b.host_sends_used + count,
                  last_message: last_message || b.last_message,
                  recent_sends: b.recent_sends ++ labels
              }
            end)

          :ets.insert(talk.table, {:budget_stack, updated})
          :ok
        end
    end
  end

  defp observe_reports_safe(talk, reports) do
    forget_ended(talk, reports)

    if is_function(talk.on_report, 1) do
      Enum.reduce(reports, :ok, fn report, acc ->
        try do
          talk.on_report.(report)
          acc
        rescue
          e ->
            if acc == :ok, do: {:raised, e, __STACKTRACE__}, else: acc
        end
      end)
    else
      :ok
    end
  end

  defp unwind_budget_segments(talk, budget) do
    if :ets.lookup_element(talk.table, :active_segments, 2, 0) > 0 do
      live_deliveries =
        for [id] <- :ets.match(talk.table, {{:delivery, :"$1"}, :_}), do: id

      ids =
        budget.roots
        |> MapSet.union(MapSet.new(live_deliveries))
        |> MapSet.to_list()

      if ids != [] do
        case NorthTalk.cancel_causal_work(talk.group, ids) do
          {:ok, %{reports: reports}} ->
            _ = observe_reports_safe(talk, reports)

            for id <- ids do
              :ets.delete(talk.table, {:delivery, id})
              :ets.delete(talk.table, {:delivery_message, id})
            end

            :ok

          {:error, _} ->
            :ok
        end
      else
        :ok
      end
    else
      :ok
    end
  end

  defp inspect_budget_fault(talk, budget, reports) do
    Enum.find_value(reports, fn
      %{"kind" => "run end", "outcome" => "errored"} = r ->
        msg_name = delivery_message(talk, r["delivery"]) || r["handler"]

        make_budget_error(talk, budget, :errored,
          script: r["script"],
          delivery: r["delivery"],
          message_name: msg_name,
          detail: get_in(r, ["error", "message"]) || get_in(r, ["error", "code"])
        )

      %{"kind" => "run end", "outcome" => "limit fault"} = r ->
        msg_name = delivery_message(talk, r["delivery"]) || r["handler"]

        make_budget_error(talk, budget, :limit_fault,
          script: r["script"],
          delivery: r["delivery"],
          message_name: msg_name,
          detail: r["limit"]
        )

      %{"kind" => "run end", "outcome" => "effect failed"} = r ->
        msg_name = delivery_message(talk, r["delivery"]) || r["handler"]

        make_budget_error(talk, budget, :effect_failed,
          script: r["script"],
          delivery: r["delivery"],
          message_name: msg_name,
          detail: get_in(r, ["effect", "detail"])
        )

      %{"kind" => "run end", "outcome" => "dropped"} = r ->
        msg_name = delivery_message(talk, r["delivery"]) || r["handler"]

        make_budget_error(talk, budget, :dropped,
          script: r["script"],
          delivery: r["delivery"],
          message_name: msg_name
        )

      %{"kind" => "effect failure"} = r ->
        make_budget_error(talk, budget, :effect_failed,
          script: r["script"],
          detail: r["detail"]
        )

      %{"kind" => "host error"} = r ->
        make_budget_error(talk, budget, :host_error,
          delivery: r["delivery"],
          detail: r["detail"] || r["code"]
        )

      %{"kind" => "stop", "reason" => reason} = r when reason != "reload" ->
        make_budget_error(talk, budget, :stop,
          script: r["script"],
          detail: reason
        )

      _ ->
        nil
    end)
  end

  @doc """
  Latches the adapter stopped, refusing further Host sends, Pumps, settles and saves.
  """
  @spec stop(t(), term()) :: :ok
  def stop(%__MODULE__{} = talk, reason \\ "stopped") do
    :ets.insert_new(talk.table, {:stopped, reason})
    :ok
  end

  @doc "Whether the adapter has been latched stopped."
  @spec stopped?(t()) :: boolean()
  def stopped?(%__MODULE__{} = talk), do: stopped_reason(talk) != nil

  @doc """
  Captures a versioned Adapter checkpoint pairing NorthTalk's Group snapshot
  with World ID, Entity lifetime state, Allocation floor and Script metadata.
  Refuses while stopped, inside a Pump or active Segment, or while
  uncommitted Entity deletions exist.
  """
  @spec save(t()) :: {:ok, map()} | {:error, term()}
  def save(%__MODULE__{} = talk) do
    with :ok <- check_not_stopped(talk) do
      cond do
        :ets.lookup_element(talk.table, :in_pump, 2, 0) > 0 ->
          {:error, :pump_in_progress}

        :ets.lookup_element(talk.table, :active_segments, 2, 0) > 0 ->
          {:error, :segment_active}

        :ets.match_object(talk.table, {{:held, :_}, :_}, 1) != :"$end_of_table" ->
          {:error, :uncommitted_deletions}

        true ->
          do_save(talk)
      end
    end
  end

  defp do_save(talk) do
    in_tx = talk.world.backend.in_transaction?(talk.world.state)
    base_floor = :ets.lookup_element(talk.table, :allocation_floor, 2, 0)

    live_floor =
      talk.world
      |> OdgnEcs.entities()
      |> Enum.reduce(base_floor, &max/2)

    case classify_entities(talk, in_tx, live_floor) do
      {:error, _} = err ->
        err

      {:ok, bound, retired, floor} ->
        with {:ok, bytes} <- NorthTalk.save(talk.group) do
          handles =
            for {{:handle, eid}, %Object{id: object_id}} <-
                  :ets.match_object(talk.table, {{:handle, :_}, :_}),
                current_entity?(talk, eid),
                into: %{} do
              {eid, object_id}
            end

          atoms =
            for [name] <- :ets.match(talk.table, {{:atom, :"$1"}, :_}), do: name

          services =
            for [name] <- :ets.match(talk.table, {{:service, :"$1"}, :_}), do: name

          positions =
            for {{:position, key}, %Object{id: id}} <-
                  :ets.match_object(talk.table, {{:position, :_}, :_}),
                into: %{} do
              atom =
                case String.split(id, " (", parts: 2) do
                  [a, _] -> a
                  _ -> id
                end

              {key, atom}
            end

          scripts =
            for {{:script_meta, name}, meta} <-
                  :ets.match_object(talk.table, {{:script_meta, :_}, :_}),
                :ets.member(talk.table, {:script, name}),
                into: %{} do
              {name, meta}
            end

          {:ok,
           %{
             version: 1,
             world_id: OdgnEcs.world_id(talk.world),
             group: bytes,
             bound_entities: Enum.sort(bound),
             retired_entities: Enum.sort(retired),
             allocation_floor: floor,
             handles: handles,
             atoms: Enum.sort(atoms),
             services: Enum.sort(services),
             positions: positions,
             scripts: scripts,
             sources: :embedded
           }}
        end
    end
  end

  defp classify_entities(talk, in_tx, floor) do
    entries = :ets.match_object(talk.table, {{:handle_gen, :_}, :_})

    Enum.reduce_while(entries, {:ok, [], [], floor}, fn {{:handle_gen, eid}, gen},
                                                        {:ok, bound, retired, acc_floor} ->
      acc_floor = max(acc_floor, eid)

      case gen do
        {:retired, _} ->
          {:cont, {:ok, bound, [eid | retired], acc_floor}}

        g when is_integer(g) ->
          if OdgnEcs.exists?(talk.world, eid) and
               OdgnEcs.entity_generation(talk.world, eid) == {:ok, g} do
            {:cont, {:ok, [eid | bound], retired, acc_floor}}
          else
            if in_tx do
              {:halt, {:error, {:uncommitted_deletion, eid}}}
            else
              {:cont, {:ok, bound, [eid | retired], acc_floor}}
            end
          end
      end
    end)
  end

  @doc """
  Settles a restored Pending call before the adapter's first Pump.
  """
  @spec settle(t(), String.t(), term()) :: :ok | {:ok, term()} | {:error, term()}
  def settle(%__MODULE__{} = talk, call_id, settlement) when is_binary(call_id) do
    with :ok <- check_not_stopped(talk) do
      case NorthTalk.settle(talk.group, call_id, settlement) do
        :ok ->
          :ets.delete(talk.table, {:unsettled_pending, call_id})
          :ok

        {:ok, _} = ok ->
          :ets.delete(talk.table, {:unsettled_pending, call_id})
          ok

        {:error, _} = err ->
          err
      end
    end
  end

  @doc """
  Restores a versioned adapter checkpoint into a fresh `OdgnEcsTalk` adapter on
  `world`. Validates the checkpoint and any `:map_entity` remapping before
  mutating the target Store or publishing the restored Group.
  """
  @spec restore(OdgnEcs.t(), map(), keyword()) :: {:ok, map()} | {:error, term()}
  def restore(%OdgnEcs{} = world, checkpoint, opts \\ []) do
    world_access = Keyword.get(opts, :world_access, :full)

    unless world_access in Builtins.world_access() do
      raise ArgumentError, "Invalid world_access: #{inspect(world_access)}"
    end

    with :ok <- validate_checkpoint(checkpoint),
         {:ok, saved_to_current, retired_in_target} <-
           resolve_entity_mapping(world, checkpoint, opts[:map_entity]) do
      do_restore(world, checkpoint, opts, world_access, saved_to_current, retired_in_target)
    end
  end

  defp validate_checkpoint(%{
         version: 1,
         group: bytes,
         world_id: wid,
         allocation_floor: floor
       })
       when is_binary(bytes) and is_binary(wid) and is_integer(floor) and floor >= 0 do
    :ok
  end

  defp validate_checkpoint(_), do: {:error, :invalid_checkpoint}

  defp resolve_entity_mapping(world, checkpoint, nil) do
    actual_world_id = OdgnEcs.world_id(world)

    if checkpoint.world_id != actual_world_id do
      {:error, {:world_id_mismatch, checkpoint.world_id, actual_world_id}}
    else
      retired_list = Map.get(checkpoint, :retired_entities, [])

      case Enum.find(retired_list, &OdgnEcs.exists?(world, &1)) do
        nil ->
          bound_list = Map.get(checkpoint, :bound_entities, [])

          {saved_to_current, extra_retired} =
            Enum.reduce(bound_list, {%{}, []}, fn eid, {mapped, ret} ->
              if OdgnEcs.exists?(world, eid),
                do: {Map.put(mapped, eid, eid), ret},
                else: {mapped, [eid | ret]}
            end)

          {:ok, saved_to_current, MapSet.new(retired_list ++ extra_retired)}

        colliding ->
          {:error, {:retired_entity_collision, colliding}}
      end
    end
  end

  defp resolve_entity_mapping(world, checkpoint, map_entity) when is_function(map_entity, 1) do
    retired_list = Map.get(checkpoint, :retired_entities, [])

    retired_collision =
      Enum.find_value(retired_list, fn retired_eid ->
        case map_entity.(retired_eid) do
          nil ->
            nil

          mapped when is_integer(mapped) ->
            if OdgnEcs.exists?(world, mapped), do: {retired_eid, mapped}

          _ ->
            nil
        end
      end)

    if retired_collision do
      {:error, {:retired_entity_mapped_to_live, retired_collision}}
    else
      bound_list = Map.get(checkpoint, :bound_entities, [])

      Enum.reduce_while(bound_list, {:ok, %{}, MapSet.new()}, fn saved_eid, {:ok, acc, used} ->
        case map_entity.(saved_eid) do
          nil ->
            {:cont, {:ok, acc, used}}

          mapped when is_integer(mapped) and mapped > 0 ->
            cond do
              not OdgnEcs.exists?(world, mapped) ->
                {:halt, {:error, {:missing_mapped_entity, saved_eid, mapped}}}

              MapSet.member?(used, mapped) ->
                {:halt, {:error, {:non_injective_mapping, mapped}}}

              true ->
                {:cont, {:ok, Map.put(acc, saved_eid, mapped), MapSet.put(used, mapped)}}
            end

          other ->
            {:halt, {:error, {:invalid_mapped_entity, saved_eid, other}}}
        end
      end)
      |> case do
        {:ok, saved_to_current, _used} -> {:ok, saved_to_current, MapSet.new()}
        {:error, _} = err -> err
      end
    end
  end

  defp do_restore(world, checkpoint, opts, world_access, saved_to_current, retired_in_target) do
    owns_owner = is_nil(opts[:owner])

    owner =
      opts[:owner] ||
        elem(NorthTalk.start_link(drive: :manual, fuel_slice: 0), 1)

    table = :ets.new(:odgn_ecs_talk, [:set, :public])
    :ets.insert(table, [{:allocation_floor, 0}, {:in_pump, 0}, {:active_segments, 0}])

    talk = %__MODULE__{
      owner: owner,
      owns_owner: owns_owner,
      world: world,
      table: table,
      location: Keyword.get(opts, :location, {"location", "in"}),
      naming: Keyword.get(opts, :naming, {"meta", ["props", "id"]}),
      limits: Keyword.get(opts, :limits, []),
      world_access: world_access,
      on_report: opts[:on_report],
      segment_coordinator: fn phase, effect -> segment(world, table, phase, effect.segment) end
    }

    talk = %{
      talk
      | entity_kind: entity_kind(talk, nil),
        atom_kind: ObjectKind.new(@atom)
    }

    :ok = NorthTalk.define_object_kind!(owner, talk.atom_kind)
    :ok = NorthTalk.define_object_kind!(owner, talk.entity_kind)

    for custom_kind <- Keyword.get(opts, :object_kinds, []) do
      :ok = NorthTalk.define_object_kind!(owner, custom_kind)
    end

    :ok =
      NorthTalk.define_capability!(
        owner,
        world_capability(talk, Keyword.get(opts, :on_show, fn _, _ -> :ok end))
      )

    :ok = NorthTalk.define_capability!(owner, clock_capability())

    hosts =
      for build <- Keyword.get(opts, :capabilities, []), into: %{} do
        %Capability{name: name} = capability = build.(talk)
        :ok = NorthTalk.define_capability!(owner, capability)
        {name, NorthTalk.grant!(owner, name)}
      end

    default_world =
      case world_access do
        :full -> %{"world" => NorthTalk.grant!(owner, "world")}
        :read_only -> %{"world" => NorthTalk.grant!(owner, "world", ops: @world_read_ops)}
        :none -> %{}
      end

    grants =
      Map.merge(%{"clock" => NorthTalk.grant!(owner, "clock")}, default_world)
      |> Map.merge(hosts)
      |> Map.merge(Keyword.get(opts, :grants, %{}))

    talk = %{talk | grants: grants}

    saved_handles = Map.get(checkpoint, :handles, %{})

    saved_object_id_to_saved_eid =
      Map.new(saved_handles, fn {saved_eid, oid} -> {oid, saved_eid} end)

    saved_atoms = MapSet.new(Map.get(checkpoint, :atoms, []))
    saved_services = MapSet.new(Map.get(checkpoint, :services, []))

    saved_position_ids =
      for {key, atom} <- Map.get(checkpoint, :positions, %{}), into: %{} do
        {"#{atom} (#{key})", atom}
      end

    custom_resolve = opts[:resolve]

    resolve_object = fn kind, id ->
      cond do
        kind == @entity ->
          with {:ok, saved_eid} <- Map.fetch(saved_object_id_to_saved_eid, id),
               {:ok, current_eid} <- Map.fetch(saved_to_current, saved_eid) do
            {:ok, current_eid}
          else
            _ -> :error
          end

        kind == @atom ->
          cond do
            MapSet.member?(saved_atoms, id) ->
              {:ok, id}

            match?("service:" <> _, id) and
                MapSet.member?(saved_services, String.replace_prefix(id, "service:", "")) ->
              {:ok, String.replace_prefix(id, "service:", "")}

            Map.has_key?(saved_position_ids, id) ->
              {:ok, Map.fetch!(saved_position_ids, id)}

            is_function(custom_resolve, 2) ->
              custom_resolve.(kind, id)

            true ->
              :error
          end

        is_function(custom_resolve, 2) ->
          custom_resolve.(kind, id)

        true ->
          :error
      end
    end

    mismatch = Keyword.get(opts, :mismatch, :reject)
    allow_loss = Keyword.get(opts, :allow_loss, false)
    keep_mailbox = Keyword.get(opts, :keep_mailbox, false)

    restore_opts = [
      grants: fn _script, name -> Map.get(grants, name) end,
      libraries: Keyword.get(opts, :libraries, []),
      mismatch: mismatch,
      keep_mailbox: keep_mailbox,
      resolve_object: resolve_object
    ]

    case NorthTalk.restore(
           owner,
           Keyword.get(opts, :name, "world"),
           checkpoint.group,
           restore_opts
         ) do
      {:error, _} = err ->
        cleanup_failed_restore(owner, owns_owner, nil, table)
        err

      {:ok, %NorthTalk.Restored{} = restored} ->
        if not allow_loss and
             (restored.discarded_runs != [] or restored.abandoned_calls != [] or
                restored.dropped_messages != []) do
          cleanup_failed_restore(owner, owns_owner, restored.group, table)

          {:error,
           {:restore_loss_refused,
            %{
              discarded_runs: restored.discarded_runs,
              abandoned_calls: restored.abandoned_calls,
              dropped_messages: restored.dropped_messages
            }}}
        else
          case apply_candidate_scripts(
                 restored,
                 checkpoint,
                 Keyword.get(opts, :scripts, %{}),
                 mismatch,
                 allow_loss,
                 keep_mailbox
               ) do
            {:error, _} = err ->
              cleanup_failed_restore(owner, owns_owner, restored.group, table)
              err

            {:ok, reloaded, reports, updated_identities} ->
              talk = %{talk | group: restored.group}

              if is_nil(opts[:map_entity]) do
                :ok = OdgnEcs.Store.advance_entity_id_floor(world, checkpoint.allocation_floor)
                note_floor(talk, checkpoint.allocation_floor)
              end

              for eid <- OdgnEcs.entities(world), do: note_floor(talk, eid)

              for {_saved_eid, oid} <- saved_handles do
                :ets.insert(table, {{:occupied_entity_id, oid}, true})
              end

              for {_saved_eid, current_eid} <- saved_to_current do
                {:ok, gen} = OdgnEcs.entity_generation(world, current_eid)
                :ets.insert(table, {{:handle_gen, current_eid}, gen})
              end

              for retired_eid <- retired_in_target do
                {:ok, gen} = OdgnEcs.entity_generation(world, retired_eid)
                :ets.insert(table, {{:handle_gen, retired_eid}, {:retired, gen}})
              end

              for {saved_eid, oid} <- saved_handles,
                  {:ok, current_eid} <- [Map.fetch(saved_to_current, saved_eid)],
                  {:ok, obj} <- [NorthTalk.object_by_id(restored.group, @entity, oid)] do
                :ets.insert(table, [
                  {{:handle, current_eid}, obj},
                  {{:object_id, oid}, current_eid}
                ])
              end

              for atom <- Map.get(checkpoint, :atoms, []),
                  {:ok, obj} <- [NorthTalk.object_by_id(restored.group, @atom, atom)] do
                :ets.insert(table, {{:atom, atom}, obj})
              end

              for service <- Map.get(checkpoint, :services, []),
                  {:ok, obj} <- [
                    NorthTalk.object_by_id(restored.group, @atom, "service:" <> service)
                  ] do
                :ets.insert(table, {{:service, service}, obj})
              end

              for {key, atom} <- Map.get(checkpoint, :positions, %{}),
                  {:ok, obj} <- [
                    NorthTalk.object_by_id(restored.group, @atom, "#{atom} (#{key})")
                  ] do
                :ets.insert(table, {{:position, key}, obj})
              end

              for {atom, entry} <- Keyword.get(opts, :atom_sources, %{}) do
                val =
                  case entry do
                    {src, s_opts} when is_binary(src) -> {src, s_opts}
                    src when is_binary(src) -> {src, []}
                  end

                :ets.insert(table, {{:source, atom}, val})
              end

              for {name, src} <- Keyword.get(opts, :scripts, %{}),
                  MapSet.member?(saved_atoms, name) do
                existing_opts =
                  case :ets.lookup(table, {:source, name}) do
                    [{_, {_, o}}] -> o
                    [] -> []
                  end

                :ets.insert(table, {{:source, name}, {src, existing_opts}})
              end

              for {name, meta} <- Map.get(checkpoint, :scripts, %{}) do
                source_identity = Map.get(updated_identities, name, meta.source_identity)

                case meta.owner do
                  {:entity, saved_eid} ->
                    case Map.fetch(saved_to_current, saved_eid) do
                      {:ok, current_eid} ->
                        :ets.insert(table, [
                          {{:script, name}, true},
                          {{:entity_script, current_eid}, name},
                          {{:script_meta, name},
                           %{
                             meta
                             | owner: {:entity, current_eid},
                               source_identity: source_identity
                           }}
                        ])

                      :error ->
                        :ok
                    end

                  _ ->
                    :ets.insert(table, [
                      {{:script, name}, true},
                      {{:script_meta, name}, %{meta | source_identity: source_identity}}
                    ])

                    if meta[:atom_copy] do
                      :ets.insert(table, {{:copy, name}, meta.atom_copy})
                    end
                end
              end

              reloaded_by_candidate = MapSet.new(Map.keys(updated_identities))

              remaining_pending =
                Enum.reject(restored.pending, &MapSet.member?(reloaded_by_candidate, &1.script))

              for pending <- remaining_pending do
                :ets.insert(table, {{:unsettled_pending, pending.call}, true})
              end

              :ok =
                OdgnEcs.on_entity_change(world, owner, table, fn event, outer? ->
                  if :ets.info(table, :owner) != :undefined,
                    do: entity_change(talk, event, outer?)
                end)

              for eid <- OdgnEcs.query(world) do
                unless :ets.member(table, {:handle_gen, eid}) do
                  remember(talk, eid)
                  handle(talk, eid)
                end
              end

              observe_reports(talk, reports)

              {:ok,
               %{
                 talk: talk,
                 pending: remaining_pending,
                 reloaded: reloaded,
                 disposed: restored.disposed,
                 discarded_runs: restored.discarded_runs,
                 dropped_messages: restored.dropped_messages,
                 abandoned_calls: restored.abandoned_calls,
                 variables_only: restored.variables_only,
                 reports: reports
               }}
          end
        end
    end
  end

  defp cleanup_failed_restore(owner, owns_owner, group, table) do
    if group, do: NorthTalk.close_group(group)
    if :ets.info(table, :owner) != :undefined, do: :ets.delete(table)
    if owns_owner, do: NorthTalk.close(owner)
    :ok
  end

  defp apply_candidate_scripts(
         restored,
         _checkpoint,
         scripts,
         _mismatch,
         _allow_loss,
         _keep_mailbox
       )
       when map_size(scripts) == 0 do
    {:ok, restored.reloaded, [], %{}}
  end

  defp apply_candidate_scripts(restored, checkpoint, scripts, mismatch, allow_loss, keep_mailbox) do
    saved_scripts = Map.get(checkpoint, :scripts, %{})
    {:ok, live_runs} = NorthTalk.live_runs(restored.group)

    plan =
      Enum.reduce_while(scripts, {:ok, []}, fn {name, new_source}, {:ok, acc} ->
        case Map.fetch(saved_scripts, name) do
          :error ->
            {:halt, {:error, {:unknown_script, name}}}

          {:ok, meta} ->
            new_id = source_identity(new_source)

            if new_id == meta.source_identity do
              {:cont, {:ok, acc}}
            else
              cond do
                mismatch == :reject ->
                  {:halt, {:error, {:script_changed, name}}}

                not allow_loss and
                    (Enum.any?(live_runs, &(&1.script == name)) or
                       Enum.any?(restored.pending, &(&1.script == name))) ->
                  {:halt, {:error, {:script_active_work, name}}}

                true ->
                  {:cont, {:ok, [{name, new_source, new_id} | acc]}}
              end
            end
        end
      end)

    with {:ok, to_reload} <- plan do
      Enum.reduce_while(
        Enum.reverse(to_reload),
        {:ok, restored.reloaded, [], %{}},
        fn {name, new_source, new_id}, {:ok, reloaded_acc, reports_acc, id_acc} ->
          case NorthTalk.reload(restored.group, name, new_source,
                 variables: :carry,
                 keep_mailbox: keep_mailbox
               ) do
            {:ok, reload_reports} ->
              dropped? =
                Enum.any?(reload_reports, fn report ->
                  report["kind"] == "run discarded" or
                    (is_list(report["droppedMessages"]) and report["droppedMessages"] != []) or
                    report["outcome"] in ["dropped", "discarded", "cancelled"]
                end)

              if not allow_loss and dropped? do
                {:halt, {:error, {:script_active_work, name}}}
              else
                reloaded_acc =
                  if name in reloaded_acc, do: reloaded_acc, else: reloaded_acc ++ [name]

                {:cont,
                 {:ok, reloaded_acc, reports_acc ++ reload_reports, Map.put(id_acc, name, new_id)}}
              end

            {:error, _} = err ->
              {:halt, err}
          end
        end
      )
    end
  end

  @doc false
  def review_scripts(talk, world, edits) do
    if Enum.all?(edits, fn
         {%{kind: :entity, eid: eid}, _, _} -> current_entity?(talk, eid)
         _ -> true
       end), do: OdgnEcsTalk.Reload.review(talk, world, edits), else: :unsupported
  end

  @doc "Outstanding NorthTalk reservation id after a lost World acknowledgement, or nil."
  def reload_attempt_id(talk), do: :ets.lookup_element(talk.table, :reload_attempt, 2, nil)

  @doc false
  defdelegate prepare_scripts(talk, review), to: OdgnEcsTalk.Reload, as: :prepare

  @doc false
  def source_identity(source) when is_binary(source) do
    :crypto.hash(:sha256, source) |> Base.encode16(case: :lower)
  end

  defp stopped_reason(talk) do
    :ets.lookup_element(talk.table, :stopped, 2, nil)
  end

  defp check_not_stopped(talk) do
    case stopped_reason(talk) do
      nil -> :ok
      reason -> {:error, {:stopped, reason}}
    end
  end

  defp record_script_meta(talk, name, owner, source, atom_copy \\ nil) do
    :ets.insert(
      talk.table,
      {{:script_meta, name},
       %{owner: owner, atom_copy: atom_copy, source_identity: source_identity(source)}}
    )
  end

  defp note_floor(talk, eid) when is_integer(eid) do
    current = :ets.lookup_element(talk.table, :allocation_floor, 2, 0)
    if eid > current, do: :ets.insert(talk.table, {:allocation_floor, eid})
    :ok
  end

  @doc """
  Detaches the Group from its World before rebuilding. Call from the process
  that started the adapter. A supplied NorthTalk owner stays alive.
  """
  @spec close(t()) :: :ok
  def close(%__MODULE__{} = talk) do
    :ok = OdgnEcs.remove_entity_listener(talk.world, talk.table)
    :ok = NorthTalk.close_group(talk.group)
    :ets.delete(talk.table)
    if talk.owns_owner, do: NorthTalk.close(talk.owner)
    :ok
  end

  # -- Handles ----------------------------------------------------------------

  @doc "The Handle of an entity, made the first time it is asked for."
  @spec handle(t(), OdgnEcs.eid()) :: Object.t()
  def handle(%__MODULE__{} = talk, eid) do
    if OdgnEcs.entity_generation(talk.world, eid) == :error do
      raise ArgumentError,
            "World generation state is unavailable; keep the World's opener alive or open a fresh World."
    end

    unless current_entity?(talk, eid),
      do: raise(ArgumentError, "object gone: Entity #{eid} was replaced or deleted")

    case :ets.lookup(talk.table, {:handle, eid}) do
      [{_, obj}] ->
        obj

      [] ->
        parent = object_for(talk, scripted_path(talk, OdgnEdl.entity_lineage(talk.world, eid)))
        object_id = allocate_entity_object_id(talk, eid)

        obj =
          NorthTalk.object!(talk.group, talk.entity_kind, object_id, eid, parent: parent)

        :ets.insert(talk.table, [{{:handle, eid}, obj}, {{:object_id, object_id}, eid}])
        obj
    end
  end

  defp allocate_entity_object_id(talk, eid) do
    preferred = Integer.to_string(eid)

    if not :ets.member(talk.table, {:occupied_entity_id, preferred}) and
         NorthTalk.object_by_id(talk.group, @entity, preferred) == :error do
      :ets.insert(talk.table, {{:occupied_entity_id, preferred}, true})
      preferred
    else
      allocate_synthetic_entity_object_id(talk, eid)
    end
  end

  defp allocate_synthetic_entity_object_id(talk, eid) do
    seq = :ets.update_counter(talk.table, :next_synthetic_id, {2, 1}, {:next_synthetic_id, 0})
    candidate = "e:#{eid}:#{seq}"

    if not :ets.member(talk.table, {:occupied_entity_id, candidate}) and
         NorthTalk.object_by_id(talk.group, @entity, candidate) == :error do
      :ets.insert(talk.table, {{:occupied_entity_id, candidate}, true})
      candidate
    else
      allocate_synthetic_entity_object_id(talk, eid)
    end
  end

  defp entity_id_for_object_id(talk, id) when is_binary(id) do
    case :ets.lookup(talk.table, {:object_id, id}) do
      [{_, eid}] ->
        eid

      [] ->
        case Integer.parse(id) do
          {eid, ""} -> eid
          _ -> nil
        end
    end
  end

  defp current_entity?(talk, eid),
    do: same_generation?(talk, eid) and OdgnEcs.exists?(talk.world, eid)

  defp same_generation?(talk, eid) do
    case {:ets.lookup(talk.table, {:handle_gen, eid}), OdgnEcs.entity_generation(talk.world, eid)} do
      {[{_, gen}], {:ok, gen}} -> true
      _ -> false
    end
  end

  defp current_element_ids(talk, eid) do
    talk |> element_ids(eid) |> Enum.filter(&:ets.member(talk.table, {:handle, &1}))
  end

  # A callback's Handle: only one already made, of the same entity (not a replacement)
  defp existing_handle(talk, eid) do
    case :ets.lookup(talk.table, {:handle, eid}) do
      [{_, obj}] -> if current_entity?(talk, eid), do: obj
      [] -> nil
    end
  end

  # Remember first creation even if the Host never asks for a Handle.
  defp remember(talk, eid) do
    note_floor(talk, eid)
    {:ok, gen} = OdgnEcs.entity_generation(talk.world, eid)
    :ets.insert_new(talk.table, {{:handle_gen, eid}, gen})
  end

  defp entity_change(talk, {:created, eid}, _), do: remember(talk, eid)

  # Only a Handle can outlive a creation undone by this rollback.
  defp entity_change(talk, {:restored, eid, previous}, _) do
    key = {:handle_gen, eid}
    first = :ets.lookup_element(talk.table, key, 2, nil)

    if is_integer(first) and first > previous and not :ets.member(talk.table, {:handle, eid}),
      do: :ets.delete(talk.table, key)
  end

  defp entity_change(talk, :commit, true), do: finish(talk)
  defp entity_change(_talk, :commit, false), do: :ok

  # Check cascades and restored generations after the backend operation.
  defp entity_change(talk, event, outer?) when event in [:deleted, :rollback] do
    present = MapSet.new(OdgnEcs.entities(talk.world))

    for {{:handle, eid}, obj} <- :ets.match_object(talk.table, {{:handle, :_}, :_}) do
      if MapSet.member?(present, eid) and same_generation?(talk, eid) do
        if :ets.take(talk.table, {:held, eid}) != [] do
          :ok = NorthTalk.release_target(talk.group, obj)
          wake(talk)
        end
      else
        if :ets.insert_new(talk.table, {{:held, eid}, obj}),
          do: :ok = NorthTalk.hold_target(talk.group, obj)
      end
    end

    if outer?, do: finish(talk)
  end

  defp finish(talk) do
    for {{:held, eid}, obj} <- :ets.match_object(talk.table, {{:held, :_}, :_}) do
      # Cancel first so retirement's owner Stop cannot discard pending replies.
      :ok = NorthTalk.cancel_target(talk.group, obj)
      :ok = NorthTalk.retire_target(talk.group, obj)
      # Cancellation is queued. Keep the original lifetime until the Group closes.
      generation = :ets.lookup_element(talk.table, {:handle_gen, eid}, 2)
      :ets.insert(talk.table, {{:handle_gen, eid}, {:retired, generation}})
      entity_script = :ets.take(talk.table, {:entity_script, eid})
      for key <- [:held, :handle], do: :ets.delete(talk.table, {key, eid})

      case entity_script do
        [{_, script_name}] when is_binary(script_name) ->
          :ets.delete(talk.table, {:script, script_name})
          :ets.delete(talk.table, {:script_meta, script_name})

        _ ->
          :ok
      end

      wake(talk)
    end

    # Also retire any Handle-less bound Entities whose deletion committed
    for {{:handle_gen, eid}, gen} <- :ets.match_object(talk.table, {{:handle_gen, :_}, :_}),
        is_integer(gen),
        not (OdgnEcs.exists?(talk.world, eid) and
               OdgnEcs.entity_generation(talk.world, eid) == {:ok, gen}) do
      :ets.insert(talk.table, {{:handle_gen, eid}, {:retired, gen}})
    end

    :ok
  end

  defp wake(talk) do
    if :ets.match_object(talk.table, {{:delivery, :_}, :_}, 1) != :"$end_of_table",
      do: :ets.insert(talk.table, {:wake, true})
  end

  def needs_pump?(talk), do: :ets.member(talk.table, :wake)

  @doc "Deletion now retires Handles automatically at the outer transaction boundary."
  @deprecated "The Store retires deleted Handles at commit"
  def drop_handle(%__MODULE__{}, _eid), do: :ok

  # -- Scripts ----------------------------------------------------------------

  @doc """
  Loads a Script owned by an atom; entities built from it climb to it.
  Options: `:grants` and `:limits`, beside the adapter's.
  """
  @spec load_atom_script(t(), String.t(), String.t(), keyword()) :: :ok | {:error, term()}
  def load_atom_script(%__MODULE__{} = talk, atom, source, opts \\ []) do
    cond do
      OdgnEdl.atom_lineage(talk.world, atom) == nil ->
        {:error, "No such atom: #{atom}"}

      atom_object(talk, atom) ->
        {:error, "Atom #{atom} already has a Script"}

      true ->
        obj = NorthTalk.object!(talk.group, talk.atom_kind, atom, atom)
        :ets.insert(talk.table, {{:atom, atom}, obj})

        case load_owned(talk, atom, obj, source, opts) do
          :ok ->
            :ets.insert(talk.table, {{:source, atom}, {source, opts}})
            record_script_meta(talk, atom, {:atom, atom}, source)
            relink(talk)

          error ->
            :ets.delete(talk.table, {:atom, atom})
            NorthTalk.dispose(talk.group, obj)
            error
        end
    end
  end

  @doc "Loads a Script owned by an entity's Handle."
  def load_entity_script(%__MODULE__{} = talk, eid, source, opts \\ []) do
    name = "entity:#{eid}"

    with :ok <- load_owned(talk, name, handle(talk, eid), source, opts) do
      :ets.insert(talk.table, {{:entity_script, eid}, name})
      record_script_meta(talk, name, {:entity, eid}, source)
      :ok
    end
  end

  @doc """
  Loads a named Script owned by an optional custom Host Object, or with no
  owner at all, applying the adapter's `:world_access`, default Grants and limits.
  Options: `:owner`, `:grants`, `:limits`.
  """
  @spec load_script(t(), String.t(), String.t(), keyword()) :: :ok | {:error, term()}
  def load_script(%__MODULE__{} = talk, name, source, opts \\ []) when is_binary(name) do
    owner = Keyword.get(opts, :owner)
    check_owner!(talk, owner)
    grants = Map.merge(talk.grants, Keyword.get(opts, :grants, %{}))
    limits = Keyword.merge(talk.limits, Keyword.get(opts, :limits, []))
    load_opts = [grants: grants, limits: limits]
    load_opts = if owner, do: Keyword.put(load_opts, :owner, owner), else: load_opts

    case NorthTalk.load(talk.group, name, source, load_opts) do
      {:ok, _} ->
        owner_meta =
          case owner do
            nil -> :none
            %Object{kind: @entity, id: oid} -> {:entity, entity_id_for_object_id(talk, oid)}
            %Object{kind: kind, id: oid} -> {:custom, kind, oid}
          end

        :ets.insert(talk.table, {{:script, name}, true})
        record_script_meta(talk, name, owner_meta, source)
        bump_revision(talk)

      {:error, _} = error ->
        error
    end
  end

  @doc """
  Loads a Service Script, or replaces its code if it is loaded already,
  keeping its Host Object. A `NorthTalk.LoadError` leaves the Script as it
  was.
  """
  def put_service_script(%__MODULE__{} = talk, service, source, opts \\ []) do
    if :ets.member(talk.table, {:service, service}) do
      id = "service:" <> service

      case NorthTalk.reload(talk.group, id, source, variables: :reset) do
        {:ok, reports} ->
          record_script_meta(talk, id, {:service, service}, source)
          bump_revision(talk)
          observe_reports(talk, reports)

        {:error, _} = error ->
          error
      end
    else
      load_service_script(talk, service, source, opts)
    end
  end

  @doc """
  Loads a Service Script: one owned by a Host Object of its own, so no
  entity's Message Path reaches it. Send to it with `request_service/4` and
  `decide_service/4`.
  """
  def load_service_script(%__MODULE__{} = talk, service, source, opts \\ []) do
    if :ets.member(talk.table, {:service, service}) do
      {:error, "Service #{service} already has a Script"}
    else
      # A Script that fails to load keeps its Object for the next try: an
      # Object's id can't be reused, even once it is disposed
      id = "service:" <> service

      obj =
        case NorthTalk.object_by_id(talk.group, talk.atom_kind.name, id) do
          {:ok, obj} -> obj
          :error -> NorthTalk.object!(talk.group, talk.atom_kind, id, service)
        end

      with :ok <- load_owned(talk, id, obj, source, opts) do
        :ets.insert(talk.table, {{:service, service}, obj})
        record_script_meta(talk, id, {:service, service}, source)
        :ok
      end
    end
  end

  @doc """
  Loads the Script of every atom and entity whose EDL declares one, reading
  each source with `read`, a function of its path. Stops at the first that
  fails, as `{:error, {path, reason}}`.
  """
  def load_scripts(%__MODULE__{} = talk, read, opts \\ []) do
    Enum.reduce_while(OdgnEdl.script_owners(talk.world), :ok, fn owner, :ok ->
      result =
        case owner do
          %{kind: :atom, name: name, src: src} -> load_atom_script(talk, name, read.(src), opts)
          %{kind: :entity, eid: eid, src: src} -> load_entity_script(talk, eid, read.(src), opts)
        end

      case result do
        :ok -> {:cont, :ok}
        {:error, reason} -> {:halt, {:error, {owner.src, reason}}}
      end
    end)
  end

  @doc """
  Compiles a Library and adds it to the Group, for Scripts loaded after it.
  Its functions may call every Capability Scripts are granted, with their
  caller's Grants, and the defined Capabilities named in `capabilities`,
  which Scripts must be granted under those names.
  """
  def add_library(%__MODULE__{} = talk, name, source, imports \\ [], capabilities \\ []) do
    with {:ok, library} <-
           NorthTalk.compile_library(talk.owner, name, "1", source,
             imports: imports,
             capabilities: Enum.uniq(Map.keys(talk.grants) ++ capabilities)
           ),
         :ok <- NorthTalk.add_library(talk.group, library) do
      bump_revision(talk)
      {:ok, library}
    end
  end

  @doc """
  Whether a Script sits on an entity's Message Path, or the entity owns one,
  so that sending it a message can be answered.
  """
  @spec scripted?(t(), OdgnEcs.eid()) :: boolean()
  def scripted?(%__MODULE__{} = talk, eid) do
    current_entity?(talk, eid) and
      (:ets.member(talk.table, {:entity_script, eid}) or
         scripted_path(talk, OdgnEdl.entity_lineage(talk.world, eid)) != [])
  end

  @doc false
  def reload_revision(talk) do
    :ets.lookup_element(talk.table, :reload_revision, 2, 0)
  rescue
    ArgumentError -> :closed
  end

  defp bump_revision(talk) do
    :ets.update_counter(talk.table, :reload_revision, {2, 1}, {:reload_revision, 0})
    :ok
  end

  defp load_owned(talk, name, obj, source, opts) do
    grants = Map.merge(talk.grants, Keyword.get(opts, :grants, %{}))
    limits = Keyword.merge(talk.limits, Keyword.get(opts, :limits, []))

    case NorthTalk.load(talk.group, name, source, owner: obj, grants: grants, limits: limits) do
      {:ok, _} ->
        :ets.insert(talk.table, {{:script, name}, true})
        bump_revision(talk)

      {:error, _} = error ->
        error
    end
  end

  defp check_owner!(_talk, nil), do: :ok

  defp check_owner!(talk, %Object{kind: @entity, id: oid}) do
    eid = entity_id_for_object_id(talk, oid)

    unless is_integer(eid) and current_entity?(talk, eid),
      do:
        raise(ArgumentError, "object gone: Entity #{inspect(eid || oid)} was replaced or deleted")

    :ok
  end

  defp check_owner!(_talk, %Object{}), do: :ok

  # -- Message Path -----------------------------------------------------------

  defp atom_object(talk, atom) do
    case :ets.lookup(talk.table, {:atom, atom}) do
      [{_, obj}] -> obj
      [] -> nil
    end
  end

  defp scripted_path(talk, bases) do
    bases
    |> MessagePath.linearize(&OdgnEdl.atom_lineage(talk.world, &1))
    |> Enum.filter(&atom_object(talk, &1))
  end

  defp atom_path(talk, atom),
    do: scripted_path(talk, OdgnEdl.atom_lineage(talk.world, atom) || [])

  # The Host Object at the head of a path of scripted atoms. The atom's own
  # Object serves the path above the atom itself; any other position gets an
  # Object of its own, owning a copy of the atom's Script.
  defp object_for(_talk, []), do: nil

  defp object_for(talk, [atom | rest] = path) do
    if rest == atom_path(talk, atom) do
      atom_object(talk, atom)
    else
      key = Enum.join(path, " ")

      case :ets.lookup(talk.table, {:position, key}) do
        [{_, obj}] ->
          obj

        [] ->
          {source, opts} =
            case :ets.lookup(talk.table, {:source, atom}) do
              [{_, found}] ->
                found

              [] ->
                raise ArgumentError,
                      "Missing source for Atom #{atom} needed to create Message Path copy #{atom}@#{key}; supply :atom_sources on restore"
            end

          obj =
            NorthTalk.object!(talk.group, talk.atom_kind, "#{atom} (#{key})", atom,
              parent: object_for(talk, rest)
            )

          script = "#{atom}@#{key}"
          :ok = load_owned(talk, script, obj, source, opts)

          :ets.insert(talk.table, [{{:position, key}, obj}, {{:copy, script}, atom}])
          record_script_meta(talk, script, {:atom, atom}, source, atom)
          obj
      end
    end
  end

  # Every path, after the set of scripted atoms changes
  defp relink(talk) do
    for {{:atom, atom}, obj} <- :ets.match_object(talk.table, {{:atom, :_}, :_}),
        do: NorthTalk.set_parent(talk.group, obj, object_for(talk, atom_path(talk, atom)))

    for {{:position, key}, obj} <- :ets.match_object(talk.table, {{:position, :_}, :_}),
        do:
          NorthTalk.set_parent(
            talk.group,
            obj,
            object_for(talk, key |> String.split(" ") |> tl())
          )

    for {{:handle, eid}, obj} <- :ets.match_object(talk.table, {{:handle, :_}, :_}),
        current_entity?(talk, eid) do
      parent = object_for(talk, scripted_path(talk, OdgnEdl.entity_lineage(talk.world, eid)))
      NorthTalk.set_parent(talk.group, obj, parent)
    end

    :ok
  end

  @doc "Decodes a stored timer's arguments for delivery."
  defdelegate timer_args(encoded), to: Values, as: :decode

  @doc """
  Lists Scripts loaded through this adapter, including distinct Message Path copies.
  Accepts the same :offset and :limit as OdgnEcs.Inspect.entities/2.
  """
  @spec inspect_scripts(t(), keyword()) :: OdgnEcs.Inspect.result([loaded_script()])
  def inspect_scripts(%__MODULE__{} = talk, opts \\ []) do
    with :ok <- inspection_ready(talk) do
      {offset, limit} = OdgnEcs.Inspect.page(opts)
      table = talk.table

      atoms = for [name] <- :ets.match(table, {{:atom, :"$1"}, :_}), do: {name, {:atom, name}}

      copies =
        for [script, name] <- :ets.match(table, {{:copy, :"$1"}, :"$2"}),
            do: {script, {:atom, name}}

      services =
        for [name] <- :ets.match(table, {{:service, :"$1"}, :_}),
            do: {"service:" <> name, {:service, name}}

      entities =
        for [id, script_name] <- :ets.match(table, {{:entity_script, :"$1"}, :"$2"}),
            do: {script_name, {:entity, id}}

      # Match TypeScript's UTF-16 code unit order before applying the page.
      scripts =
        (atoms ++ copies ++ services ++ entities)
        |> Enum.sort_by(fn {script, _} ->
          :unicode.characters_to_binary(script, :utf8, :utf16)
        end)
        |> Enum.slice(offset, limit)
        |> Enum.map(fn {script, owner} ->
          owner =
            case owner do
              {:entity, id} ->
                entity = handle_identity(talk, id) || raise "Missing Handle for Script #{script}"
                Map.put(entity, :kind, :entity)

              {kind, name} ->
                %{kind: kind, name: name}
            end

          %{script: script, owner: owner}
        end)

      {:ok, scripts}
    end
  end

  @doc """
  Reads unfinished Runs in NorthTalk order, including those already suspended.
  The Receiver is the Entity targeted by this Run. A Service has no Entity Receiver.
  Accepts the same :offset and :limit as OdgnEcs.Inspect.entities/2.
  """
  @spec inspect_active_runs(t(), keyword()) ::
          OdgnEcs.Inspect.result([active_run()]) | {:error, %NorthTalk.HostError{}}
  def inspect_active_runs(%__MODULE__{} = talk, opts \\ []) do
    with :ok <- inspection_ready(talk),
         {offset, limit} = OdgnEcs.Inspect.page(opts),
         {:ok, runs} <- NorthTalk.live_runs(talk.group) do
      {:ok, runs |> Enum.slice(offset, limit) |> Enum.map(&active_run(talk, &1))}
    end
  end

  defp active_run(talk, run) do
    service =
      case run.script do
        "service:" <> name -> if :ets.member(talk.table, {:service, name}), do: name
        _ -> nil
      end

    %{
      id: run.id,
      script: run.script,
      status: run.status,
      target: run.target,
      receiver: receiver(talk, run.target),
      service: service
    }
  end

  defp receiver(talk, {@entity, key}) do
    case entity_id_for_object_id(talk, key) do
      id when is_integer(id) -> handle_identity(talk, id)
      _ -> nil
    end
  end

  defp receiver(_talk, _target), do: nil

  defp inspection_ready(talk) do
    with :ok <- OdgnEcs.Inspect.check_ready(talk.world) do
      if :ets.info(talk.table, :owner) == :undefined, do: {:error, :unavailable}, else: :ok
    end
  end

  # Reading must never create a Handle or load a Script copy.
  defp handle_identity(talk, id) do
    case :ets.lookup_element(talk.table, {:handle_gen, id}, 2, nil) do
      {:retired, generation} ->
        OdgnEcs.Inspect.identity(talk.world, id, generation)

      generation when is_integer(generation) ->
        if :ets.member(talk.table, {:handle, id}),
          do: OdgnEcs.Inspect.identity(talk.world, id, generation)

      nil ->
        nil
    end
  end

  # -- Sending ----------------------------------------------------------------

  @doc """
  Delivers a message to an entity. Returns its delivery id. Options:
  `:host`, a term `delivery/2` gives the Delivery's Capability calls.
  """
  def deliver(%__MODULE__{} = talk, eid, message, args \\ [], opts \\ []) do
    with :ok <- check_not_stopped(talk),
         obj = handle(talk, eid),
         :ok <- charge_host_sends(talk, 1, ["entity:#{eid}:#{message}"], message),
         {:ok, id} <- NorthTalk.deliver(talk.group, obj, message, args) do
      note(talk, id, entry(eid, opts), message)
      {:ok, id}
    end
  end

  @doc "Broadcasts a message to every listening Script in the Group."
  def broadcast(%__MODULE__{} = talk, message, args \\ [], opts \\ []) do
    with :ok <- check_not_stopped(talk),
         :ok <- charge_host_sends(talk, 1, ["broadcast:#{message}"], message),
         {:ok, id} <- NorthTalk.broadcast(talk.group, message, args) do
      note(talk, id, entry(nil, opts), message)
      {:ok, id}
    end
  end

  @doc "Delivers a message to a Service Script without waiting for a reply."
  def deliver_service(%__MODULE__{} = talk, service, message, args \\ [], opts \\ []) do
    with :ok <- check_not_stopped(talk),
         obj = service_object!(talk, service),
         :ok <- charge_host_sends(talk, 1, ["service:#{service}:#{message}"], message),
         {:ok, id} <- NorthTalk.deliver(talk.group, obj, message, args) do
      note(talk, id, entry(nil, opts), message)
      {:ok, id}
    end
  end

  @doc "Delivers a message directly to a named Script."
  def deliver_script(%__MODULE__{} = talk, script, message, args \\ [], opts \\ []) do
    with :ok <- check_not_stopped(talk),
         :ok <-
           (
             script_exists!(talk, script)
             :ok
           ),
         :ok <- charge_host_sends(talk, 1, ["script:#{script}:#{message}"], message),
         {:ok, id} <- NorthTalk.deliver(talk.group, {:script, script}, message, args) do
      note(talk, id, entry(nil, opts), message)
      {:ok, id}
    end
  end

  @doc "Delivers a message to a Host Object (such as a custom Host Object or Handle)."
  def deliver_to(%__MODULE__{} = talk, %Object{} = target, message, args \\ [], opts \\ []) do
    with :ok <- check_not_stopped(talk),
         receiver = check_target_receiver!(talk, target),
         :ok <- charge_host_sends(talk, 1, ["#{target.kind}:#{target.id}:#{message}"], message),
         {:ok, id} <- NorthTalk.deliver(talk.group, target, message, args) do
      note(talk, id, entry(receiver, opts), message)
      {:ok, id}
    end
  end

  @doc """
  Validates every target in `items` before enqueueing any item, enqueues all
  Host sends in caller order, and Pumps synchronously until idle.
  Options: `:between`, as in `pump_until_idle/3`, and `:budget`, a Run budget
  map or keyword list (`:fuel`, `:host_sends`).
  """
  def deliver_batch(%__MODULE__{} = talk, items, now, opts \\ []) when is_list(items) do
    case Keyword.pop(opts, :budget) do
      {nil, rest_opts} ->
        do_deliver_batch(talk, items, now, rest_opts)

      {budget, rest_opts} ->
        with_budget(talk, budget, fn -> do_deliver_batch(talk, items, now, rest_opts) end)
    end
  end

  defp do_deliver_batch(talk, items, now, opts) do
    with :ok <- check_can_pump(talk) do
      resolved = Enum.map(items, &resolve_batch_item!(talk, &1))
      labels = Enum.map(resolved, &elem(&1, 0))
      last_message = if resolved == [], do: nil, else: elem(List.last(resolved), 1)

      charge_result =
        if resolved == [],
          do: :ok,
          else: charge_host_sends(talk, length(resolved), labels, last_message)

      with :ok <- charge_result do
        ids =
          for {_label, _msg, op} <- resolved do
            {:ok, id} = enqueue_batch_item(talk, op)
            id
          end

        with {:ok, next_deadline} <- pump_until_idle(talk, now, opts) do
          {:ok, %{ids: ids, next_deadline: next_deadline}}
        end
      end
    end
  end

  defp resolve_batch_item!(talk, item) do
    args = Map.get(item, :args, [])
    send_opts = if Map.has_key?(item, :host), do: [host: item.host], else: []
    message = Map.fetch!(item, :message)

    cond do
      Map.get(item, :broadcast) == true ->
        {"broadcast:#{message}", message, {:broadcast, message, args, send_opts}}

      Map.has_key?(item, :to) ->
        eid = item.to

        {"entity:#{eid}:#{message}", message,
         {:object, handle(talk, eid), eid, message, args, send_opts}}

      Map.has_key?(item, :service) ->
        {"service:#{item.service}:#{message}", message,
         {:object, service_object!(talk, item.service), nil, message, args, send_opts}}

      Map.has_key?(item, :script) ->
        script_exists!(talk, item.script)

        {"script:#{item.script}:#{message}", message,
         {:script, item.script, message, args, send_opts}}

      Map.has_key?(item, :target) ->
        %Object{} = target = item.target
        receiver = check_target_receiver!(talk, target)

        {"#{target.kind}:#{target.id}:#{message}", message,
         {:object, target, receiver, message, args, send_opts}}

      true ->
        raise ArgumentError, "Invalid batch delivery item: #{inspect(item)}"
    end
  end

  defp enqueue_batch_item(talk, {:broadcast, message, args, send_opts}) do
    with {:ok, id} <- NorthTalk.broadcast(talk.group, message, args) do
      note(talk, id, entry(nil, send_opts), message)
      {:ok, id}
    end
  end

  defp enqueue_batch_item(talk, {:script, script, message, args, send_opts}) do
    with {:ok, id} <- NorthTalk.deliver(talk.group, {:script, script}, message, args) do
      note(talk, id, entry(nil, send_opts), message)
      {:ok, id}
    end
  end

  defp enqueue_batch_item(talk, {:object, target, receiver, message, args, send_opts}) do
    with {:ok, id} <- NorthTalk.deliver(talk.group, target, message, args) do
      note(talk, id, entry(receiver, send_opts), message)
      {:ok, id}
    end
  end

  defp script_exists!(talk, script) do
    unless :ets.member(talk.table, {:script, script}) do
      raise ArgumentError, "No Script named #{script}"
    end
  end

  defp check_target_receiver!(talk, %Object{kind: kind, id: id, group: group} = obj) do
    unless group in [talk.group.name, nil] and
             NorthTalk.object_by_id(talk.group, kind, id) ==
               {:ok, %Object{kind: kind, id: id, group: talk.group.name}} do
      raise ArgumentError, "#{kind} #{id} does not belong to Group #{talk.group.name}"
    end

    if kind == @entity do
      check_owner!(talk, obj)
      entity_id_for_object_id(talk, id)
    else
      nil
    end
  end

  @doc """
  Sends a Request to an entity and Pumps once at `now`. Returns the
  `NorthTalk.Pending`, for `NorthTalk.await/2`. Takes `deliver/5`'s options.
  """
  def request(%__MODULE__{} = talk, eid, message, args, now, opts \\ []),
    do: send_request(talk, handle(talk, eid), entry(eid, opts), message, args, now)

  @doc """
  Asks an entity's Message Path by a Decision. Returns its `NorthTalk.Pending`.
  Takes `deliver/5`'s options.
  """
  def decide(%__MODULE__{} = talk, eid, message, args \\ [], opts \\ []) do
    with :ok <- check_not_stopped(talk),
         obj = handle(talk, eid),
         :ok <- charge_host_sends(talk, 1, ["decide:entity:#{eid}:#{message}"], message),
         {:ok, pending} <- NorthTalk.decide(talk.group, obj, message, args) do
      note(talk, pending.delivery, entry(eid, opts), message)
      {:ok, pending}
    end
  end

  @doc "A Request to a Service Script, Pumped once at `now`. Takes `deliver/5`'s options."
  def request_service(%__MODULE__{} = talk, service, message, args, now, opts \\ []),
    do: send_request(talk, service_object!(talk, service), entry(nil, opts), message, args, now)

  @doc "A Decision asked of a Service Script. Takes `deliver/5`'s options."
  def decide_service(%__MODULE__{} = talk, service, message, args \\ [], opts \\ []) do
    with :ok <- check_not_stopped(talk),
         obj = service_object!(talk, service),
         :ok <- charge_host_sends(talk, 1, ["decide:service:#{service}:#{message}"], message),
         {:ok, pending} <- NorthTalk.decide(talk.group, obj, message, args) do
      note(talk, pending.delivery, entry(nil, opts), message)
      {:ok, pending}
    end
  end

  defp service_object!(talk, service) do
    case :ets.lookup(talk.table, {:service, service}) do
      [{_, obj}] -> obj
      [] -> raise ArgumentError, "No Service Script named #{service}"
    end
  end

  defp check_can_pump(talk) do
    with :ok <- check_not_stopped(talk) do
      if :ets.match_object(talk.table, {{:unsettled_pending, :_}, :_}, 1) != :"$end_of_table" do
        unsettled =
          for [id] <- :ets.match(talk.table, {{:unsettled_pending, :"$1"}, :_}), do: id

        {:error, {:unsettled_pending_calls, Enum.sort(unsettled)}}
      else
        :ok
      end
    end
  end

  @doc "Pumps the Group once, with the Clock at `now` (a `DateTime`)."
  def pump(%__MODULE__{} = talk, now) do
    with :ok <- check_can_pump(talk) do
      stack = current_budget_stack(talk)
      budgeted? = stack != []
      fuel_cap = if budgeted?, do: budget_fuel_cap(stack), else: nil

      if budgeted? and fuel_cap != nil and fuel_cap <= 0 do
        [top | _] = stack

        err =
          make_budget_error(talk, top, :budget_fuel_exhausted,
            detail: "fuel budget #{top.fuel} exhausted"
          )

        stop(talk, err.reason)
        {:error, err}
      else
        OdgnEcs.during_execution(talk.world, fn ->
          guarded_pump(talk, now, fuel_cap, budgeted?)
        end)
      end
    end
  end

  defp finalize_budgeted_pump(talk, pumped) do
    _ = record_budget_fuel(talk, Map.get(pumped, :fuel_used, 0))
    :ok = collect_report_roots(talk, pumped.reports)
    [top | rest] = record_budget_scripts(talk, pumped.reports)
    # Inspect faults BEFORE observe_reports_safe/forget_ended clears delivery_message entries
    fault = inspect_budget_fault(talk, top, pumped.reports)
    observer_status = observe_reports_safe(talk, pumped.reports)

    cond do
      top.pending_fault != nil ->
        {reason, detail, message_name} = top.pending_fault
        :ets.insert(talk.table, {:budget_stack, [%{top | pending_fault: nil} | rest]})
        unwind_budget_segments(talk, top)

        err =
          make_budget_error(talk, top, reason,
            detail: detail,
            message_name: message_name
          )

        stop(talk, err.reason)
        {:error, err}

      pumped.state == "sliced" ->
        unwind_budget_segments(talk, top)

        err =
          fault ||
            make_budget_error(talk, top, :budget_fuel_exhausted,
              detail: "fuel budget #{top.fuel} exhausted"
            )

        stop(talk, err.reason)
        {:error, err}

      fault != nil ->
        unwind_budget_segments(talk, top)
        stop(talk, fault.reason)
        {:error, fault}

      true ->
        case observer_status do
          :ok -> {:ok, pumped}
          {:raised, e, stacktrace} -> reraise(e, stacktrace)
        end
    end
  end

  defp guarded_pump(talk, now, fuel_cap, budgeted?) do
    :ets.delete(talk.table, :wake)
    :ets.update_counter(talk.table, :in_pump, {2, 1}, {:in_pump, 0})

    pump_opts =
      if fuel_cap != nil,
        do: [now: now, fuel_slice: 0, fuel_cap: fuel_cap],
        else: [now: now, fuel_slice: 0]

    try do
      # Exclusive manual pumping with Fuel Slices disabled; per-Run limits stay active
      with {:ok, %{reports: reports} = pumped} = result <- NorthTalk.pump(talk.group, pump_opts) do
        if budgeted? do
          finalize_budgeted_pump(talk, pumped)
        else
          observe_reports(talk, reports)
          result
        end
      end
    after
      :ets.update_counter(talk.table, :in_pump, {2, -1}, {:in_pump, 0})
    end
  end

  @doc """
  Pumps the Group with the Clock at `now` until it is idle: no Run is
  sliced, and `:between`, called after each Pump, gave no more work.
  `:between` is a function of no arguments returning whether it sent more,
  such as notices a Capability queued. Returns when NorthTalk next needs
  pumping, as a `DateTime`, or `nil`.
  """
  @spec pump_until_idle(t(), DateTime.t(), keyword()) ::
          {:ok, DateTime.t() | nil} | {:error, term()}
  def pump_until_idle(%__MODULE__{} = talk, now, opts \\ []) do
    between = Keyword.get(opts, :between, fn -> false end)

    with {:ok, pump} <- pump(talk, now) do
      more? = between.()

      if pump.state == "sliced" or more? or needs_pump?(talk),
        do: pump_until_idle(talk, now, opts),
        else: {:ok, deadline(pump.next_deadline)}
    end
  end

  defp deadline(nil), do: nil

  defp deadline(text) do
    {:ok, dt, _} = DateTime.from_iso8601(text)
    dt
  end

  @typedoc """
  How a Request or Decision stands: its Handler `replied` with a value,
  `passed` (no Handler, or a Decision allowed), was `vetoed` with a reason,
  `failed` with an error, or is still `waiting`.
  """
  @type outcome ::
          {:replied, term()}
          | :passed
          | {:vetoed, term()}
          | {:failed, term()}
          | :waiting

  @doc """
  The outcome of a Request or Decision as the Group stands now, without
  Pumping. Once it is anything but `:waiting`, the adapter is done with it,
  and asking again is an error.
  """
  @spec outcome(term()) :: outcome()
  def outcome(%NorthTalk.Pending{} = pending) do
    case NorthTalk.await(pending, 0) do
      {:error, %NorthTalk.HostError{code: "timeout"}} ->
        :waiting

      result ->
        NorthTalk.release_pending(pending)
        normalise(result)
    end
  end

  defp normalise({:ok, %NorthTalk.Result{value: value}}), do: {:replied, value}
  defp normalise({:ok, %NorthTalk.Verdict{verdict: :allowed}}), do: :passed

  defp normalise({:ok, %NorthTalk.Verdict{verdict: :vetoed, vetoes: [veto | _]}}),
    do: {:vetoed, veto.reason}

  defp normalise({:ok, %NorthTalk.Verdict{verdict: :vetoed}}), do: {:vetoed, nil}

  defp normalise({:ok, %NorthTalk.Verdict{undecided: entries}} = result) do
    if Enum.any?(entries, &(&1.outcome == "cancelled")), do: cancelled(), else: {:failed, result}
  end

  defp normalise({:error, %NorthTalk.ScriptError{outcome: "cancelled"}}), do: cancelled()
  defp normalise({:error, %NorthTalk.ScriptError{outcome: "unhandled"}}), do: :passed
  defp normalise({:error, error}), do: {:failed, error}
  defp normalise(other), do: {:failed, other}

  defp cancelled,
    do: {:failed, %NorthTalk.ScriptError{outcome: "cancelled", error: %{"code" => "object gone"}}}

  @doc """
  Gives up on a Request or Decision still waiting, so the adapter holds
  nothing for it. Its Run carries on unless its Script is replaced.
  """
  def abandon(%NorthTalk.Pending{} = pending) do
    NorthTalk.release_pending(pending)
    :ok
  end

  @doc """
  The Delivery whose work a Capability `call` is part of, as
  `%{receiver: eid, host: term}`, or `nil` for one the adapter didn't send
  or has forgotten. `receiver` is `nil` for a Service Script, and `host` is
  the `:host` option it was sent with, or `nil`.
  """
  @spec delivery(t(), NorthTalk.Call.t()) :: %{receiver: OdgnEcs.eid() | nil, host: term()} | nil
  def delivery(%__MODULE__{} = talk, %NorthTalk.Call{delivery: id}) when is_binary(id) do
    case :ets.lookup(talk.table, {:delivery, id}) do
      [{_, entry}] -> entry
      [] -> nil
    end
  end

  def delivery(%__MODULE__{}, _call), do: nil

  @doc "Opens per-Step causal-root tracking for `OdgnEcsEngine`."
  def begin_step(%__MODULE__{table: table}) do
    :ets.insert(table, {:step_roots, MapSet.new()})
    :ok
  end

  @doc "Closes per-Step causal-root tracking after a confirmed Store commit."
  def commit_step(%__MODULE__{table: table}) do
    :ets.delete(table, :step_roots)
    :ok
  end

  @doc """
  Cancels queued messages, suspended Runs, and descendants rooted in the
  current Step without Pumping user code, returning `{:ok, surviving_deadline}`
  or `:unchanged` when the Step admitted no Script work.
  """
  def rollback_step(%__MODULE__{table: table, group: group} = talk) do
    roots =
      case :ets.take(table, :step_roots) do
        [{:step_roots, set}] -> MapSet.to_list(set)
        [] -> []
      end

    if roots == [] do
      :unchanged
    else
      case NorthTalk.cancel_causal_work(group, roots) do
        {:ok, %{reports: reports, next_deadline: next}} ->
          observe_reports(talk, reports)

          for id <- roots do
            :ets.delete(table, {:delivery, id})
            :ets.delete(table, {:delivery_message, id})
          end

          {:ok, deadline(next)}

        {:error, _} = err ->
          err
      end
    end
  end

  defp entry(eid, opts), do: %{receiver: eid, host: opts[:host]}

  defp note(talk, id, entry, message) do
    :ets.insert(talk.table, [{{:delivery, id}, entry}, {{:delivery_message, id}, message}])

    if :ets.lookup_element(talk.table, :in_pump, 2, 0) > 0,
      do: :ets.insert(talk.table, {:wake, true})

    record_budget_root(talk, id)

    case :ets.lookup(talk.table, :step_roots) do
      [{:step_roots, roots}] ->
        :ets.insert(talk.table, {:step_roots, MapSet.put(roots, id)})

      [] ->
        :ok
    end
  end

  # The Request is noted before its first Pump, so its Run can find it
  defp send_request(talk, obj, entry, message, args, now) do
    with :ok <- check_can_pump(talk),
         :ok <- charge_host_sends(talk, 1, ["request:#{obj.kind}:#{obj.id}:#{message}"], message),
         {:ok, pending} <- NorthTalk.send_request(talk.group, obj, message, args) do
      note(talk, pending.delivery, entry, message)

      case pump(talk, now) do
        {:ok, _} -> {:ok, pending}
        {:error, _} = err -> err
      end
    end
  end

  defp observe_reports(talk, reports) do
    forget_ended(talk, reports)

    if is_function(talk.on_report, 1) do
      for report <- reports, do: talk.on_report.(report)
    end

    :ok
  end

  # A Delivery is done with once its causal work has ended
  defp forget_ended(talk, reports) do
    ended =
      for %{"kind" => "causal work", "rootDelivery" => id} = report <- reports,
          Map.get(report, "liveRuns", 0) == 0 and Map.get(report, "queuedMessages", 0) == 0 do
        :ets.delete(talk.table, {:delivery, id})
        :ets.delete(talk.table, {:delivery_message, id})
        id
      end

    if ended != [] do
      case :ets.lookup(talk.table, :step_roots) do
        [{:step_roots, roots}] ->
          :ets.insert(
            talk.table,
            {:step_roots, Enum.reduce(ended, roots, &MapSet.delete(&2, &1))}
          )

        [] ->
          :ok
      end
    end

    :ok
  end

  @doc """
  The name a Script's timers and the like are scoped by: the Script's own,
  or, for a copy of an atom's Script (`atom@path`), the atom's.
  """
  def script_name(%__MODULE__{} = talk, script) do
    case :ets.lookup(talk.table, {:copy, script}) do
      [{_, atom}] -> atom
      [] -> script
    end
  end

  # -- Capabilities -----------------------------------------------------------

  defp clock_capability do
    Capability.from_functions("clock", %{
      "now" => {[result: "any"] ++ Builtins.clock_now(), fn [], call -> {:ok, call_now(call)} end}
    })
  end

  defp call_now(%{now: now}) when is_binary(now),
    do:
      NorthTalk.Value.decode(
        Jason.decode!(Jason.encode!(%{"$instant" => now}), objects: :ordered_objects)
      )

  defp call_now(%{now: now}), do: now

  defp world_capability(talk, on_show) do
    world = talk.world
    {location, field} = talk.location

    handlers = %{
      "change" => fn [thing, name, value], _ ->
        with {:ok, eid} <- live(talk, thing),
             :ok <- check_handles(talk, value),
             data = Values.from_value(value, &entity_id_for_object_id(talk, &1)),
             :ok <- check_references(talk, name, data),
             :ok <- put(world, eid, name, data),
             do: {:ok, nil}
      end,
      "remove" => fn [thing, name], _ ->
        with {:ok, eid} <- live(talk, thing),
             :ok <- remove(world, eid, name),
             do: {:ok, nil}
      end,
      "destroy" => fn [thing], _ ->
        with {:ok, eid} <- live(talk, thing),
             :ok <- delete(world, eid),
             do: {:ok, nil}
      end,
      "moveTo" => fn [thing, place], _ ->
        with {:ok, eid} <- live(talk, thing),
             {:ok, place} <- live(talk, place),
             :ok <- put(world, eid, location, %{field => place}),
             do: {:ok, nil}
      end,
      "find" => fn [place, name], _ ->
        if OdgnEcs.component(world, name) do
          found =
            for eid <-
                  current_element_ids(
                    talk,
                    Values.from_value(place, &entity_id_for_object_id(talk, &1))
                  ),
                OdgnEcs.get(world, eid, name) != nil,
                h = existing_handle(talk, eid),
                do: h

          {:ok, found}
        else
          {:error, %{code: "invalid value", message: "Unknown component #{name}"}}
        end
      end,
      "resolve" => fn [id], _ ->
        case Values.from_value(id) do
          eid when is_integer(eid) -> {:ok, existing_handle(talk, eid)}
          _ -> {:ok, nil}
        end
      end,
      "named" => fn [name], _ ->
        case OdgnEdl.entity_named(world, name) do
          nil -> {:ok, nil}
          eid -> {:ok, existing_handle(talk, eid)}
        end
      end,
      "show" => fn [actor, text], _ ->
        with {:ok, eid} <- live(talk, actor) do
          on_show.(eid, text)
          :noreply
        end
      end
    }

    operations =
      Map.new(world_operations(:full), fn {name, decl} ->
        {name, {decl, Map.fetch!(handlers, name)}}
      end)

    Capability.from_functions("world", operations,
      coordinator: fn _ -> talk.segment_coordinator end
    )
  end

  @doc false
  def world_operations(access) do
    entity = %{"object" => @entity}

    operations = %{
      "change" => [args: [entity, "text", "any"], cost: 1, segment_bound: true, command: true],
      "remove" => [args: [entity, "text"], cost: 1, segment_bound: true, command: true],
      "destroy" => [args: [entity], cost: 1, segment_bound: true, command: true],
      "moveTo" => [args: [entity, entity], cost: 1, segment_bound: true, command: true],
      "find" => [args: [entity, "text"], result: %{"list" => entity}, cost: 1],
      "resolve" => [args: ["number"], result: %{"optional" => entity}, cost: 1],
      "named" => [args: ["text"], result: %{"optional" => entity}, cost: 1],
      "show" => [
        args: [entity, "text"],
        cost: 1,
        mode: :fire_and_forget,
        segment_bound: true,
        command: true
      ]
    }

    case access do
      :full -> operations
      :read_only -> Map.take(operations, @world_read_ops)
      :none -> %{}
    end
  end

  # Each Segment is a Store savepoint inside the caller's transaction (Hero World ADR 0015)
  defp segment(world, table, phase, segment) do
    name = "talk_" <> String.replace(to_string(segment), ~r/[^A-Za-z0-9_]/, "_")

    result =
      case phase do
        :begin -> OdgnEcs.savepoint(world, name)
        :commit -> OdgnEcs.release(world, name)
        :rollback -> OdgnEcs.rollback_to(world, name)
      end

    if result == :ok do
      update_op = if phase == :begin, do: {2, 1}, else: {2, -1, 0, 0}
      :ets.update_counter(table, :active_segments, update_op, {:active_segments, 0})
      :ok
    else
      {:failed, inspect(result)}
    end
  end

  defp live(talk, %Object{kind: @entity, id: oid}) do
    case entity_id_for_object_id(talk, oid) do
      eid when is_integer(eid) -> require_current(talk, eid)
      _ -> {:error, %{code: "object gone", message: "Entity #{oid} is gone"}}
    end
  end

  @doc false
  def require_current(talk, eid) do
    if current_entity?(talk, eid),
      do: {:ok, eid},
      else: {:error, %{code: "object gone", message: "Entity #{eid} is gone"}}
  end

  defp check_handles(talk, %Object{kind: @entity} = obj) do
    with {:ok, _} <- live(talk, obj), do: :ok
  end

  defp check_handles(talk, %NorthTalk.Map{entries: entries}),
    do: check_handles(talk, Map.new(entries))

  defp check_handles(talk, map) when is_map(map) and not is_struct(map),
    do: check_handles(talk, Map.values(map))

  defp check_handles(talk, list) when is_list(list) do
    Enum.reduce_while(list, :ok, fn value, _ ->
      case check_handles(talk, value) do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  defp check_handles(_, _), do: :ok

  defp check_references(talk, name, data) do
    with %Component{columns: columns} when is_map(data) <- OdgnEcs.component(talk.world, name) do
      Enum.find_value(columns, :ok, fn column ->
        eid = data[column.name]

        if column.type == :eid and is_integer(eid) and not current_entity?(talk, eid),
          do: require_current(talk, eid)
      end)
    else
      _ -> :ok
    end
  end

  defp put(world, eid, name, data) do
    case OdgnEcs.put(world, eid, name, data) do
      :ok -> :ok
      {:error, error} -> {:error, %{code: "invalid value", message: error.message}}
    end
  end

  defp remove(world, eid, name) do
    case OdgnEcs.remove(world, eid, name) do
      :ok -> :ok
      {:error, error} -> {:error, %{code: "invalid value", message: error.message}}
    end
  end

  defp delete(world, eid) do
    case OdgnEcs.delete(world, eid) do
      :ok -> :ok
      {:error, error} -> {:error, %{code: "invalid value", message: error.message}}
    end
  end

  # -- The entity Object Kind -------------------------------------------------

  defp entity_kind(talk, _group) do
    world = talk.world

    props =
      for {name, component} <- OdgnEcs.definitions(world), into: %{} do
        {name,
         [
           get_cost: Builtins.property_cost(),
           get: fn eid ->
             case current_entity?(talk, eid) && OdgnEcs.get(world, eid, name) do
               data when is_map(data) ->
                 {:ok, Values.component(component, data, &existing_handle(talk, &1))}

               _ ->
                 {:ok, nil}
             end
           end
         ]}
      end

    ObjectKind.new(@entity,
      props: props,
      parent_kinds: [@atom],
      elements: [
        shape: %{"object" => @entity},
        count_cost: Builtins.element_cost(),
        at_cost: Builtins.element_cost(),
        find_cost: Builtins.element_cost(),
        count: fn eid -> {:ok, length(current_element_ids(talk, eid))} end,
        at: fn eid, i ->
          ids = current_element_ids(talk, eid)
          member = if i > 0, do: Enum.at(ids, i - 1), else: Enum.at(ids, i)
          {:ok, member && existing_handle(talk, member)}
        end,
        find: fn eid, name ->
          member = Enum.find(current_element_ids(talk, eid), &(element_name(talk, &1) == name))
          {:ok, member && existing_handle(talk, member)}
        end
      ]
    )
  end

  @doc "Entities whose Location is `eid`, in ID order, omitting gone Entities."
  def element_ids(%__MODULE__{world: world, location: location} = talk, eid) do
    if current_entity?(talk, eid),
      do: Enum.filter(elements(world, eid, location: location), &current_entity?(talk, &1)),
      else: []
  end

  @doc """
  The Elements of `place`: the entities whose Location it is, in id order.
  The one place a World is asked what is in a place, through the indexed
  Location Reference.

    * `:select` - component names to read with each one, giving
      `[{eid, %{name => data}}]` as `OdgnEcs.select/3` does.
    * `:with` and `:where` - narrow them, as in `OdgnEcs.query/2`.
    * `:location` - the `{component, property}` that holds a Location,
      `{"location", "in"}` by default.
  """
  def elements(%OdgnEcs{} = world, place, opts \\ []) do
    {location, field} = Keyword.get(opts, :location, {"location", "in"})

    query = [
      with: Keyword.get(opts, :with, []),
      where: [{location, field, place} | Keyword.get(opts, :where, [])]
    ]

    case {OdgnEcs.component(world, location), opts[:select]} do
      {nil, _} -> []
      {_, nil} -> OdgnEcs.query(world, query)
      {_, names} -> OdgnEcs.select(world, names, query)
    end
  end

  @doc "An Element's name, from the naming field, or `nil`."
  def element_name(%__MODULE__{world: world, naming: {component, path}} = talk, eid) do
    case current_entity?(talk, eid) && OdgnEcs.component(world, component) &&
           OdgnEcs.get(world, eid, component) do
      data when is_map(data) -> get_in(data, path)
      _ -> nil
    end
  end
end
