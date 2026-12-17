defmodule OdgnEcs.RouterTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Error, Format, Router}

  defmodule EchoWriter do
    use GenServer

    def start_link(opts), do: GenServer.start_link(__MODULE__, opts)

    @impl true
    def init(label), do: {:ok, label}

    @impl true
    def handle_call(:raise_boom, _from, _state), do: raise("writer boom")

    def handle_call({:sleep, ms}, _from, state) do
      Process.sleep(ms)
      {:reply, {:ok, state}, state}
    end

    def handle_call(msg, _from, state), do: {:reply, {:ok, state, msg}, state}
  end

  test "places, normalises, locates, replaces, lists and unplaces World IDs" do
    id_a = Format.generate_world_id()
    id_b = Format.generate_world_id()
    {:ok, pid_a} = EchoWriter.start_link(:a)
    {:ok, pid_b} = EchoWriter.start_link(:b)

    router = Router.new()
    assert Router.worlds(router) == []
    assert Router.placements(router) == %{}

    # Normalises uppercase UUID to canonical lowercase
    {:ok, router} = Router.place(router, String.upcase(id_a), pid_a)
    assert Router.locate(router, id_a) == {:ok, pid_a}
    assert Router.locate(router, String.upcase(id_a)) == {:ok, pid_a}

    # Refuses accidental overwrite unless replace: true
    assert {:error, %Error{kind: :already_placed}} = Router.place(router, id_a, pid_b)
    {:ok, router} = Router.place(router, id_a, pid_b, replace: true)
    assert Router.locate(router, id_a) == {:ok, pid_b}

    {:ok, router} = Router.place(router, id_b, pid_a)
    assert Router.worlds(router) == Enum.sort([id_a, id_b])
    assert Router.placements(router) == %{id_a => pid_b, id_b => pid_a}

    # Unplace is idempotent
    {:ok, router} = Router.unplace(router, id_a)
    assert {:error, %Error{kind: :unplaced_world}} = Router.locate(router, id_a)
    {:ok, router} = Router.unplace(router, id_a)
    assert Router.worlds(router) == [id_b]

    GenServer.stop(pid_a)
    GenServer.stop(pid_b)
  end

  test "validates World IDs, targets, options and timeouts" do
    id = Format.generate_world_id()
    router = Router.new()

    assert {:error, %Error{kind: :invalid_value}} = Router.place(router, "bad-uuid", self())
    assert {:error, %Error{kind: :invalid_value}} = Router.locate(router, "bad-uuid")
    assert {:error, %Error{kind: :invalid_value}} = Router.unplace(router, "bad-uuid")
    assert {:error, %Error{kind: :invalid_value}} = Router.call(router, "bad-uuid", :ping)
    assert {:error, %Error{kind: :invalid_value}} = Router.place(router, id, nil)
    assert {:error, %Error{kind: :invalid_value}} = Router.place(router, id, 123)

    assert {:error, %Error{kind: :invalid_value}} =
             Router.place(router, id, self(), replace: :yes)

    assert {:error, %Error{kind: :invalid_value}} = Router.call(router, id, :ping, -1)

    assert_raise ArgumentError, fn -> Router.new(dispatch: :not_a_fun) end
    assert_raise Error, fn -> Router.new(placements: %{"not-a-uuid" => self()}) end
  end

  test "routes calls to GenServer targets, function targets and custom dispatchers" do
    id_a = Format.generate_world_id()
    id_b = Format.generate_world_id()
    {:ok, pid} = EchoWriter.start_link(:server)

    router =
      Router.new(
        placements: %{
          id_a => pid,
          id_b => fn req -> {:fn_reply, req} end
        }
      )

    assert {:ok, :server, :hello} = Router.call(router, id_a, :hello)
    assert {:fn_reply, :hello} = Router.call(router, id_b, :hello)

    custom =
      Router.new(
        dispatch: fn target, req, timeout -> {:custom, target, req, timeout} end,
        placements: %{id_a => %{node: :node_a, writer: :w}}
      )

    assert {:custom, %{node: :node_a, writer: :w}, :step, 250} =
             Router.call(custom, id_a, :step, 250)

    GenServer.stop(pid)
  end

  test "reports :writer_timeout on call timeout and :writer_unreachable for stopped/down Writers without swallowing Writer exceptions" do
    id_a = Format.generate_world_id()
    id_b = Format.generate_world_id()
    {:ok, pid_a} = EchoWriter.start_link(:a)
    {:ok, pid_b} = EchoWriter.start_link(:b)

    {:ok, router} = Router.place(Router.new(), id_a, pid_a)
    {:ok, router} = Router.place(router, id_b, pid_b)

    # Timeout returns :writer_timeout (unknown outcome; retry with same Idempotency key)
    assert {:error, %Error{kind: :writer_timeout, message: timeout_msg}} =
             Router.call(router, id_a, {:sleep, 200}, 20)

    assert timeout_msg =~ "unknown"
    assert timeout_msg =~ "Idempotency key"

    # Application exception inside Writer propagates instead of being masked
    Process.flag(:trap_exit, true)

    assert {{%RuntimeError{message: "writer boom"}, _}, _} =
             catch_exit(Router.call(router, id_b, :raise_boom))

    # Stopped process returns :writer_unreachable
    GenServer.stop(pid_a)
    assert {:error, %Error{kind: :writer_unreachable}} = Router.call(router, id_a, :ping)

    # Unreachable remote node returns :writer_unreachable
    id_c = Format.generate_world_id()
    {:ok, router} = Router.place(router, id_c, {:missing_writer, :"ghost@127.0.0.1"})
    assert {:error, %Error{kind: :writer_unreachable}} = Router.call(router, id_c, :ping)
  end
end
