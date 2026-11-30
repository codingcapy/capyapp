import { FaUserFriends } from "react-icons/fa";
import { Friend, useCreateFriendMutation } from "../lib/api/friend";
import useAuthStore from "../store/AuthStore";
import { useState } from "react";
import { socket } from "../routes/dashboard";

export default function AddFriend(props: { friends: Friend[] | undefined }) {
  const { mutate: createFriend, isPending: createFriendPending } =
    useCreateFriendMutation();
  const { user } = useAuthStore();
  const [notification, setNotification] = useState("");
  const [successNotification, setSuccessNotification] = useState("");
  const { friends } = props;

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = (e.target as HTMLFormElement).email.value;
    if (user && email == user.email) return setNotification("That's yourself!");
    friends?.forEach((friend) => {
      if (user && friend.email == email) {
        setNotification("This person is already your friend");
        throw new Error("existing friend");
      }
    });
    createFriend(
      { userEmail: user!.email, friendEmail: email },
      {
        onSuccess: (result) => {
          setNotification("");
          setSuccessNotification(
            result.status === "accepted"
              ? "Friend added successfully!"
              : "Friend request sent!",
          );
          socket.emit("friend", { targetUserId: result.friendId });
        },
        onError: (errorMessage) => setNotification(errorMessage.toString()),
      },
    );
  }

  return (
    <div className="md:w-[55%] md:h-screen bg-[#15151a] md:bg-[#202020] overflow-auto">
      <div className="fixed top-0 left-0 md:left-[30%] flex bg-[#15151a] md:bg-[#202020] p-5 w-screen md:w-[54%]">
        <FaUserFriends size={25} className="" />
        <div className="ml-2 text-xl">Add Friend</div>
      </div>
      <form onSubmit={handleSubmit} className="pt-[100px] p-5 flex flex-col">
        <input
          type="email"
          placeholder="Enter friend's email address"
          className="border p-2"
          id="email"
          name="email"
          required
        />
        {createFriendPending ? (
          <div>Adding friend...</div>
        ) : (
          <button className="border-2 border-cyan-600 text-cyan-600 font-bold px-5 py-2 my-5 w-[300px] mx-auto rounded hover:bg-cyan-600 hover:text-black ease-in-out duration-300">
            Add
          </button>
        )}
      </form>
      <div className="text-red-400 text-center">{notification}</div>
      <div className="text-green-400 text-center">{successNotification}</div>
    </div>
  );
}
