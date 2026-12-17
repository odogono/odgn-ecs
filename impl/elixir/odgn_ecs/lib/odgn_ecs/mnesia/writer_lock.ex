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

  def active_for_table(table) do
    GenServer.call(__MODULE__, {:active_for_table, table})
  end

  @impl true
  def init(:ok), do: {:ok, %{locks: %{}, monitors: %{}}}

  @impl true
  def handle_call({:acquire, key, owner_pid}, _from, %{locks: locks, monitors: monitors} = state) do
    case Map.fetch(locks, key) do
      {:ok, %{owner: holder_pid}} ->
        {:reply, {:error, holder_pid}, state}

      :error ->
        lease_ref = make_ref()
        mon_ref = Process.monitor(owner_pid)

        next_locks =
          Map.put(locks, key, %{owner: owner_pid, monitor: mon_ref, lease: lease_ref})

        next_monitors = Map.put(monitors, mon_ref, key)
        {:reply, {:ok, lease_ref}, %{state | locks: next_locks, monitors: next_monitors}}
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

  def handle_call({:active_for_table, table}, _from, %{locks: locks} = state) do
    active =
      for {{^table, world_id}, %{owner: owner}} <- locks do
        {world_id, owner}
      end

    {:reply, active, state}
  end

  @impl true
  def handle_info(
        {:DOWN, mon_ref, :process, _pid, _reason},
        %{locks: locks, monitors: monitors} = state
      ) do
    case Map.pop(monitors, mon_ref) do
      {nil, _} ->
        {:noreply, state}

      {key, next_monitors} ->
        {:noreply, %{state | locks: Map.delete(locks, key), monitors: next_monitors}}
    end
  end
end
