import { FaUserFriends } from "react-icons/fa";
import {
  Friend,
  getBlockedByEmailQueryOptions,
  getFriendRequestsByEmailQueryOptions,
  useAcceptFriendRequestMutation,
  useDenyFriendRequestMutation,
} from "../lib/api/friend";
import profilePic from "/capypaul01.jpg";
import { socket } from "../routes/dashboard";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import useAuthStore from "../store/AuthStore";
import { UserFriend } from "@server/schemas/userfriends";

export default function Friends(props: {
  clickedAddFriend: () => void;
  clickedFriend: (currentFriend: Friend | null) => void;
  friends: Friend[] | undefined;
  userFriends: UserFriend[] | undefined;
  setFriend: (friend: Friend | null) => void;
  friend: Friend | null;
  handleCreateChat: () => void;
  handleBlock: () => void;
  handleUnblock: () => void;
  createChatPending: boolean;
  friendsLoading: boolean;
  friendsError: Error | null;
}) {
  const {
    clickedAddFriend,
    clickedFriend,
    friends,
    userFriends,
    setFriend,
    friend,
    handleCreateChat,
    handleBlock,
    handleUnblock,
    createChatPending,
    friendsLoading,
    friendsError,
  } = props;
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const [contextMenu, setContextMenu] = useState<{
    visible: boolean;
    x: number;
    y: number;
  } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const userFriend =
    userFriends &&
    friend &&
    userFriends?.find((userFriend) => friend?.email == userFriend?.friendEmail);
  const isBlocked = userFriend && userFriend.blocked;
  const { data: friendRequests } = useQuery(
    getFriendRequestsByEmailQueryOptions(user?.email || ""),
  );
  const { data: blockedUsers } = useQuery(
    getBlockedByEmailQueryOptions(user?.email || ""),
  );
  const { mutate: acceptRequest } = useAcceptFriendRequestMutation();
  const { mutate: denyRequest } = useDenyFriendRequestMutation();
  const [showBlocked, setShowBlocked] = useState(false);

  function handleAccept(requester: Friend) {
    acceptRequest(
      { userEmail: user!.email, friendEmail: requester.email },
      {
        onSuccess: (result) => {
          // let the requester's lists refresh live
          socket.emit("friend", { targetUserId: result.friendId });
        },
      },
    );
  }

  function handleDeny(requester: Friend) {
    // deliberately no socket event: the requester isn't told
    denyRequest({ userEmail: user!.email, friendEmail: requester.email });
  }

  useEffect(() => {
    const friendHandler = () => {
      queryClient.invalidateQueries({ queryKey: ["friends"] });
      queryClient.invalidateQueries({ queryKey: ["friendrequests"] });
      queryClient.invalidateQueries({ queryKey: ["userfriends"] });
      queryClient.invalidateQueries({ queryKey: ["blocked"] });
    };
    socket.on("friend", friendHandler);
    return () => {
      socket.off("friend", friendHandler);
    };
  }, []);

  function handleContextMenu(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault();
    setContextMenu({ visible: true, x: event.clientX, y: event.clientY });
  }

  function handleClickOutside(event: MouseEvent) {
    if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
      setContextMenu(null);
    }
  }

  useEffect(() => {
    document.addEventListener("click", handleClickOutside);
    return () => document.removeEventListener("click", handleClickOutside);
  }, []);

  return (
    <div className="relative md:w-[15%] md:border-r-[1px] border-zinc-700 bg-[#15151a] md:bg-zinc-900 md:h-screen overflow-y-auto">
      <div
        className="fixed top-0 left-0 bg-[#15151a] md:bg-zinc-900 px-5 pt-5 w-screen md:w-[14%]"
        onClick={clickedAddFriend}
      >
        <div className="flex">
          <FaUserFriends size={25} className="" />
          <div className="ml-2 text-xl">Friends</div>
        </div>
        <div className="py-3 my-2 cursor-pointer hover:bg-slate-600 transition-all ease duration-300">
          + Add a friend
        </div>
      </div>
      <div className="p-5 pt-[120px]">
        {friendRequests && friendRequests.length > 0 && (
          <div className="mb-4">
            <div className="text-xs uppercase text-zinc-400 mb-1">
              Friend requests — {friendRequests.length}
            </div>
            {friendRequests.map((r) => (
              <div key={r.userId} className="flex items-center py-2 px-1">
                <img
                  src={r.profilePic ? r.profilePic : profilePic}
                  className="w-[32px] rounded-full"
                />
                <div className="ml-2 flex-1 truncate">{r.username}</div>
                <button
                  title="Accept"
                  className="px-2 text-green-400 hover:bg-slate-600 rounded"
                  onClick={() => handleAccept(r)}
                >
                  ✓
                </button>
                <button
                  title="Deny"
                  className="px-2 text-red-400 hover:bg-slate-600 rounded"
                  onClick={() => handleDeny(r)}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
        {friendsLoading ? (
          <div>Loading...</div>
        ) : friendsError ? (
          <div>Error loading friends</div>
        ) : friends ? (
          friends.map((f) => (
            <div
              onClick={() => clickedFriend(f)}
              className="flex py-2 px-1 cursor-pointer hover:bg-slate-600 transition-all ease duration-300"
              onContextMenu={(e) => {
                handleContextMenu(e);
                setFriend(f);
              }}
              key={f.userId}
            >
              <img
                src={f.profilePic ? f.profilePic : profilePic}
                className="w-[40px] rounded-full"
              />
              <div className="ml-2 py-2">{f.username}</div>
            </div>
          ))
        ) : (
          <div>Add a new friend!</div>
        )}
        {blockedUsers && blockedUsers.length > 0 && (
          <div className="mt-4">
            <div
              className="text-xs uppercase text-zinc-400 mb-1 cursor-pointer"
              onClick={() => setShowBlocked((v) => !v)}
            >
              Blocked — {blockedUsers.length} {showBlocked ? "▲" : "▼"}
            </div>
            {showBlocked &&
              blockedUsers.map((b) => (
                <div
                  key={b.userId}
                  onClick={() => clickedFriend(b)}
                  className="flex py-2 px-1 cursor-pointer hover:bg-slate-600 transition-all ease duration-300"
                >
                  <img
                    src={b.profilePic ? b.profilePic : profilePic}
                    className="w-[32px] rounded-full"
                  />
                  <div className="ml-2 py-1 truncate">{b.username}</div>
                </div>
              ))}
          </div>
        )}
      </div>
      {contextMenu?.visible && (
        <div
          ref={menuRef}
          className="absolute bg-[#1A1A1A] p-2 z-[99] border border-[#555555] rounded"
          style={{ top: contextMenu.y, left: contextMenu.x }}
        >
          <button
            className="block px-4 py-2 hover:bg-[#373737] w-full text-left"
            onClick={() => {
              clickedFriend(friend);
              setContextMenu(null);
            }}
          >
            Profile
          </button>
          {createChatPending ? (
            <div>Creating chat...</div>
          ) : (
            <button
              className="block px-4 py-2 hover:bg-[#373737] w-full text-left"
              onClick={() => {
                handleCreateChat();
                setContextMenu(null);
              }}
            >
              Start Chat
            </button>
          )}
          {!isBlocked ? (
            <button
              className="block px-4 py-2 hover:bg-[#373737] w-full text-left text-red-400"
              onClick={() => {
                handleBlock();
                setContextMenu(null);
              }}
            >
              Block
            </button>
          ) : (
            <button
              className="block px-4 py-2 hover:bg-[#373737] w-full text-left text-red-400"
              onClick={() => {
                handleUnblock();
                setContextMenu(null);
              }}
            >
              Unblock
            </button>
          )}
        </div>
      )}
    </div>
  );
}
