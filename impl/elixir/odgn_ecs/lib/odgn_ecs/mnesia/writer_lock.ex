defmodule OdgnEcs.Mnesia.WriterLock do
  @moduledoc false

  use GenServer

  # Tracks exclusive single-Writer leases per `{table, world_id}`, monitored
  # against the owning process so leases release automatically on owner exit
  # while allowing `close/1` or `set_world_id/2` handoff from any process that
  # holds the lease token.

  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, :ok, Keyword.put_new(opts, :name, __MODULE__))
  end

  def acquire(table, world_id, owner_pid \\ self()) do
    GenServer.call(__MODULE__, {:acquire, {table, world_id}, owner_pid})
  end

  def release(table, world_id, lease_ref) do
    GenServer.call(__MODULE__, {:release, {table, world_id}, lease_ref})
  end

  def acquire_table_lock(table, owner_pid \\ self()) do
    GenServer.call(__MODULE__, {:acquire_table_lock, table, owner_pid})
  end

  def release_table_lock(table, lease_ref) do
    GenServer.call(__MODULE__, {:release_table_lock, table, lease_ref})
  end

  @impl true
  def init(:ok), do: {:ok, %{locks: %{}, table_locks: %{}, monitors: %{}}}

  @impl true
  def handle_call(
        {:acquire, {table, _world_id} = key, owner_pid},
        _from,
        %{locks: locks, table_locks: table_locks, monitors: monitors} = state
      ) do
    case Map.fetch(table_locks, table) do
      {:ok, %{owner: holder_pid}} ->
        {:reply, {:error, {:table_locked, holder_pid}}, state}

      :error ->
        case Map.fetch(locks, key) do
          {:ok, %{owner: holder_pid}} ->
            {:reply, {:error, holder_pid}, state}

          :error ->
            lease_ref = make_ref()
            mon_ref = Process.monitor(owner_pid)

            next_locks =
              Map.put(locks, key, %{owner: owner_pid, monitor: mon_ref, lease: lease_ref})

            next_monitors = Map.put(monitors, mon_ref, {:world, key})
            {:reply, {:ok, lease_ref}, %{state | locks: next_locks, monitors: next_monitors}}
        end
    end
  end

  def handle_call({:release, key, lease_ref}, _from, %{locks: locks, monitors: monitors} = state) do
    case Map.fetch(locks, key) do
      {:ok, %{lease: ^lease_ref, monitor: mon_ref}} ->
        Process.demonitor(mon_ref, [:flush])

        {:reply, :ok,
         %{state | locks: Map.delete(locks, key), monitors: Map.delete(monitors, mon_ref)}}

      _ ->
        {:reply, :ok, state}
    end
  end

  def handle_call(
        {:acquire_table_lock, table, owner_pid},
        _from,
        %{locks: locks, table_locks: table_locks, monitors: monitors} = state
      ) do
    active_worlds =
      for {{^table, world_id}, %{owner: owner}} <- locks do
        {world_id, owner}
      end

    cond do
      Map.has_key?(table_locks, table) ->
        {:reply, {:error, {:table_locked, table_locks[table].owner}}, state}

      active_worlds != [] ->
        {:reply, {:error, {:active_writers, active_worlds}}, state}

      true ->
        lease_ref = make_ref()
        mon_ref = Process.monitor(owner_pid)

        next_table_locks =
          Map.put(table_locks, table, %{owner: owner_pid, monitor: mon_ref, lease: lease_ref})

        next_monitors = Map.put(monitors, mon_ref, {:table, table})

        {:reply, {:ok, lease_ref},
         %{state | table_locks: next_table_locks, monitors: next_monitors}}
    end
  end

  def handle_call(
        {:release_table_lock, table, lease_ref},
        _from,
        %{table_locks: table_locks, monitors: monitors} = state
      ) do
    case Map.fetch(table_locks, table) do
      {:ok, %{lease: ^lease_ref, monitor: mon_ref}} ->
        Process.demonitor(mon_ref, [:flush])

        {:reply, :ok,
         %{
           state
           | table_locks: Map.delete(table_locks, table),
             monitors: Map.delete(monitors, mon_ref)
         }}

      _ ->
        {:reply, :ok, state}
    end
  end

  @impl true
  def handle_info(
        {:DOWN, mon_ref, :process, _pid, _reason},
        %{locks: locks, table_locks: table_locks, monitors: monitors} = state
      ) do
    case Map.pop(monitors, mon_ref) do
      {nil, _} ->
        {:noreply, state}

      {{:world, key}, next_monitors} ->
        {:noreply, %{state | locks: Map.delete(locks, key), monitors: next_monitors}}

      {{:table, table}, next_monitors} ->
        {:noreply,
         %{state | table_locks: Map.delete(table_locks, table), monitors: next_monitors}}
    end
  end
end
