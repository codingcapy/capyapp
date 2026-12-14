import { Message } from "@server/schemas/messages";
import { Friend } from "../lib/api/friend";
import useAuthStore from "../store/AuthStore";
import profilePic from "/capypaul01.jpg";
import { MdModeEditOutline } from "react-icons/md";
import { FaTrashCan } from "react-icons/fa6";
import { FaReply } from "react-icons/fa";
import { useEffect, useRef, useState } from "react";
import {
  useDeleteMessageMutation,
  useUpdateMessageMutation,
} from "../lib/api/messages";
import { PiSmiley } from "react-icons/pi";
import emojis from "../emojis/emojis";
import { Reaction } from "@server/schemas/reactions";
import { Chat } from "@server/schemas/chats";
import {
  useCreateReactionMutation,
  useDeleteReactionMutation,
} from "../lib/api/reaction";
import { socket } from "../routes/dashboard";
import { useQueryClient } from "@tanstack/react-query";
import { ImageMessage } from "@server/schemas/images";
import { useDeleteImageMutation } from "../lib/api/images";

export default function MessageComponent(props: {
  message: Message;
  friends: Friend[];
  setFriend: (state: Friend | null) => void;
  replyMode: boolean;
  setReplyMode: (state: boolean) => void;
  setReplyContent: (state: string) => void;
  participants: Friend[] | undefined;
  reactions: Reaction[] | undefined;
  chat: Chat | null;
  clickedFriend: (state: Friend) => void;
  handleCreateReaction: (
    e: React.FormEvent<HTMLFormElement>,
    message: Message | null,
  ) => void;
  editMessageId: number | null;
  setEditMessageId: (state: number | null) => void;
  images: ImageMessage[] | undefined;
}) {
  const { user } = useAuthStore();
  const {
    message,
    setReplyMode,
    setFriend,
    setReplyContent,
    participants,
    reactions,
    chat,
    clickedFriend,
    handleCreateReaction,
    editMessageId,
    setEditMessageId,
    images,
  } = props;
  const participantReply = participants?.filter(
    (participant) => participant.userId === message.replyUserId,
  );
  const participant = participants?.filter(
    (participant) => participant.userId === message.userId,
  );
  const username = user && user.username.toString();
  const isDeleted = message.status === "deleted";
  const [editMode, setEditMode] = useState(false);
  const [editContent, setEditContent] = useState(message.content);
  const isEditing =
    !isDeleted && (editMode || editMessageId === message.messageId);

  // Keep the draft in sync with the real content whenever the form is closed,
  // so an abandoned draft never shows up the next time editing opens.
  useEffect(() => {
    if (!isEditing) setEditContent(message.content);
  }, [isEditing, message.content]);
  const [deleteMode, setDeleteMode] = useState(false);
  const { mutate: deleteMessage } = useDeleteMessageMutation();
  const { mutate: updateMessage, isPending: isUpdating } =
    useUpdateMessageMutation();
  const [emojiMode, setEmojiMode] = useState(false);
  const emojisRef = useRef<HTMLDivElement>(null);
  const { mutate: createReaction } = useCreateReactionMutation();
  const { mutate: deleteReaction } = useDeleteReactionMutation();
  const { mutate: deleteImage } = useDeleteImageMutation();
  const queryClient = useQueryClient();
  const ref = useRef<HTMLDivElement>(null);
  const [contextMenu, setContextMenu] = useState<{
    visible: boolean;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setReplyMode(false);
        setEditMode(false);
        setDeleteMode(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  function handleDelete(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    deleteMessage(
      { messageId: (message && message.messageId) || 0 },
      {
        onSuccess: (deletedMessage) => {
          socket.emit("message", deletedMessage);
        },
      },
    );
    setDeleteMode(false);
    images?.map(
      (image) =>
        image.messageId === message.messageId &&
        deleteImage({ imageId: image.imageId }),
    );
  }

  function closeEdit() {
    setEditMode(false);
    setEditMessageId(null);
  }

  function handleUpdate(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isDeleted || isUpdating) return;
    // Blank edits are rejected by the server too; keep the form open so the
    // user can fix the text or cancel.
    if (editContent.trim().length === 0) return;
    // Nothing changed: close without a request and without marking it edited.
    if (editContent === message.content) {
      closeEdit();
      return;
    }
    updateMessage(
      { messageId: message.messageId, content: editContent },
      {
        onSuccess: (updatedMessage) => {
          socket.emit("message", updatedMessage);
          closeEdit();
        },
      },
    );
  }

  function handleDeleteReaction(id: number) {
    const reactionId = id;
    deleteReaction(
      {
        chatId: chat!.chatId,
        reactionId,
      },
      {
        onSuccess: () => {
          socket.emit("reaction", { chatId: chat!.chatId });
        },
      },
    );
    setEmojiMode(false);
  }

  useEffect(() => {
    const reactionHandler = (data: { chatId: number }) => {
      queryClient.invalidateQueries({ queryKey: ["reactions", data.chatId] });
    };
    socket.on("reaction", reactionHandler);
    return () => {
      socket.off("reaction", reactionHandler);
    };
  }, []);

  const handleClickOutsideEmojis = (event: MouseEvent) => {
    if (
      emojisRef.current &&
      !emojisRef.current.contains(event.target as Node)
    ) {
      setEmojiMode(false);
    }
  };

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setEmojiMode(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  useEffect(() => {
    document.addEventListener("mousedown", handleClickOutsideEmojis);
    return () => {
      document.removeEventListener("mousedown", handleClickOutsideEmojis);
    };
  }, []);

  function renderMessageContent(content: string) {
    if (!participants) return content;
    // Build a regex dynamically from participant names
    const names = participants.map((p) => p.username).join("|");
    const mentionRegex = new RegExp(`@(${names})`, "g");
    const parts = [];
    let lastIndex = 0;
    let match;
    while ((match = mentionRegex.exec(content)) !== null) {
      const [fullMatch, name] = match;
      const startIndex = match.index;
      // Push the text before the mention
      if (startIndex > lastIndex) {
        parts.push(content.slice(lastIndex, startIndex));
      }
      // Find the participant object
      const participant = participants.find((p) => p.username === name);
      if (participant) {
        parts.push(
          <span
            key={`${name}-${startIndex}`}
            onClick={() => clickedFriend(participant)}
            className="text-[#06b6d4] hover:cursor-pointer"
          >
            {fullMatch}
          </span>,
        );
      } else {
        // If no participant found, render as plain text
        parts.push(fullMatch);
      }
      lastIndex = startIndex + fullMatch.length;
    }
    // Push remaining text after the last mention
    if (lastIndex < content.length) {
      parts.push(content.slice(lastIndex));
    }
    return parts;
  }

  return (
    <div
      className="hover:bg-zinc-800 group"
      data-testid="message-row"
      data-message-id={message.messageId}
    >
      {message.replyContent &&
        (message.replyUserId === user?.userId ? (
          <div className="text-gray-400 pt-2 pl-10">
            <div className="flex cursor-pointer">
              <img
                src={user.profilePic || profilePic}
                className="w-[20px] h-[20px]  rounded-full mx-2"
                onClick={() => clickedFriend(user)}
              />
              <span
                className="font-bold pr-2 hover:underline"
                onClick={() => clickedFriend(user)}
              >
                @{user.username}
              </span>{" "}
              {message.replyContent}
            </div>
          </div>
        ) : (
          <div className="text-gray-400 pt-2 pl-10">
            <div className="flex cursor-pointer">
              <img
                src={
                  (participantReply && participantReply[0].profilePic) ||
                  profilePic
                }
                className="w-[20px] h-[20px] rounded-full mx-2"
                onClick={() =>
                  participantReply && clickedFriend(participantReply[0])
                }
              />
              <span
                className="font-bold pr-2 hover:cursor-pointer hover:underline"
                onClick={() =>
                  participantReply && clickedFriend(participantReply[0])
                }
              >
                @{participantReply && participantReply[0].username}
              </span>{" "}
              {message.replyContent}
            </div>
          </div>
        ))}
      <div
        className={`${message.replyContent ? "px-3 pb-3" : "p-3"} flex transition-all ease duration-300`}
      >
        {deleteMode && (
          <div>
            <form
              onSubmit={handleDelete}
              className="fixed top-[35%] left-[40%] text-xl z-10 bg-gray-900 p-10 rounded flex flex-col"
            >
              <div className="text-lg font-bold">Delete message</div>
              <div className="text-sm mb-10">
                Are you sure you want to delete this message?
              </div>
              <div className="flex justify-between text-sm">
                <div></div>
                <div>
                  <button
                    onClick={() => setDeleteMode(false)}
                    className="px-3 py-2 bg-gray-800 mr-2 rounded"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-3 py-2 bg-red-500 ml-2 text-sm rounded"
                  >
                    Delete
                  </button>
                </div>
              </div>
            </form>
            <div className="fixed top-0 left-0 bg-black opacity-50 w-screen h-screen z-0"></div>
          </div>
        )}
        <img
          src={user?.profilePic ? user.profilePic : profilePic}
          className="w-[40px] h-[40px] rounded-full mr-2 cursor-pointer"
          onClick={() => user && clickedFriend(user)}
        />
        <div className="w-[100%]">
          <div className="flex justify-between">
            <div className="flex">
              <div
                className="font-bold px-1 cursor-pointer hover:underline"
                onClick={() => user && clickedFriend(user)}
              >
                {username}
              </div>
              <div className="pl-2 text-gray-400">
                on {message.createdAt.toString().slice(0, 25)}
              </div>
            </div>
            <div className="flex">
              <div className="cursor-pointer mx-2 hidden group-hover:flex opacity-100 transition-opacity">
                <PiSmiley size={22} onClick={() => setEmojiMode(!emojiMode)} />
              </div>
              <div
                onClick={() => {
                  setReplyMode(true);
                  setFriend(user);
                  setReplyContent(message.content.toString());
                }}
                className="cursor-pointer px-2 hidden group-hover:flex opacity-100 transition-opacity"
              >
                <FaReply size={20} className="" />
              </div>
              {!isDeleted && (
                <div
                  onClick={() => setEditMode(true)}
                  className="cursor-pointer px-2 hidden group-hover:flex opacity-100 transition-opacity"
                >
                  <MdModeEditOutline size={20} className="" />
                </div>
              )}
              <div
                onClick={() => setDeleteMode(true)}
                className="cursor-pointer px-2 hidden group-hover:flex opacity-100 transition-opacity"
              >
                <FaTrashCan size={20} className="text-red-400" />
              </div>
            </div>
          </div>
          {isEditing ? (
            <form onSubmit={handleUpdate}>
              <input
                type="text"
                name="content"
                data-testid="edit-message-input"
                autoFocus
                maxLength={25000}
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
                className="bg-gray-900 border border-gray-500 rounded w-[98%] px-2"
              />
              <div className="text-xs flex">
                <div className="text-xs mr-1">escape to</div>
                <button
                  type="button"
                  onClick={closeEdit}
                  className="text-cyan-600 cursor-pointer"
                >
                  cancel
                </button>
                <div className="mx-1">• enter to</div>
                <button type="submit" className="text-cyan-600 cursor-pointer">
                  submit
                </button>
              </div>
            </form>
          ) : (
            <div className="overflow-wrap break-word">
              {renderMessageContent(message.content)}
              {message.editedAt && !isDeleted && (
                <span
                  data-testid="message-edited"
                  className="ml-1 text-xs text-gray-400"
                  title={`Edited ${message.editedAt.toLocaleString()}`}
                >
                  (edited)
                </span>
              )}
            </div>
          )}
          {images &&
            images.map(
              (image) =>
                image.messageId === message.messageId && (
                  <img
                    src={image.imageUrl}
                    data-testid="message-image"
                    className="w-[50%] mt-[10px]"
                    key={image.imageId}
                  />
                ),
            )}
          <div className="flex">
            {Object.entries(
              reactions
                ?.filter((reaction) => reaction.messageId === message.messageId)
                .reduce<Record<string, Reaction[]>>((acc, reaction) => {
                  if (!acc[reaction.content]) acc[reaction.content] = [];
                  acc[reaction.content].push(reaction);
                  return acc;
                }, {}) || {},
            ).map(([content, groupedReactions]) => {
              const count = groupedReactions.length;
              const userReaction = groupedReactions.find(
                (r) => r.userId === user?.userId,
              );
              return (
                <div
                  key={content}
                  onClick={() => {
                    const messageId = message.messageId;
                    const chatId = chat?.chatId || 0;
                    const userId = user?.userId || "";

                    if (userReaction) {
                      handleDeleteReaction(userReaction.reactionId);
                    } else {
                      createReaction(
                        {
                          messageId,
                          chatId,
                          userId,
                          content,
                        },
                        {
                          onSuccess: () => {
                            socket.emit("reaction", { chatId });
                          },
                        },
                      );
                    }
                  }}
                  className={`flex items-center px-2 py-[1px] rounded m-1 cursor-pointer ${
                    userReaction
                      ? "bg-[#285684] border border-[#0080ff]"
                      : "bg-[#3b3b3b]"
                  }`}
                  title={
                    userReaction
                      ? "Click to remove your reaction"
                      : "React to this message"
                  }
                >
                  <div className="mr-1">{content}</div>
                  <div className="text-xs">{count}</div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {emojiMode && (
        <div
          className={`fixed bottom-[250px] right-[13%] md:right-[30%] z-50 grid grid-cols-5 md:grid-cols-9 gap-2 text-xl bg-zinc-800 p-3 rounded`}
          ref={emojisRef}
        >
          {emojis.map((emoji) => (
            <form
              onSubmit={(e) => {
                handleCreateReaction(e, message);
                setEmojiMode(false);
              }}
              key={emoji}
            >
              <input
                type="text"
                defaultValue={emoji}
                name="content"
                className="hidden"
              />
              <button
                type="submit"
                className="cursor-pointer hover:bg-zinc-700"
              >
                {emoji}
              </button>
            </form>
          ))}
        </div>
      )}
      {contextMenu?.visible && (
        <div
          className="absolute bg-[#1A1A1A] p-2 z-[99] border border-[#555555] rounded"
          style={{ top: contextMenu.y, left: contextMenu.x }}
        >
          <button className="block px-4 py-2 hover:bg-[#373737] w-full text-left ">
            Reply
          </button>
          <button className="block px-4 py-2 hover:bg-[#373737] w-full text-left ">
            Edit
          </button>
          <button className="block px-4 py-2 hover:bg-[#373737] w-full text-left ">
            Add Reaction
          </button>
          <button className="block px-4 py-2 hover:bg-[#373737] w-full text-left text-red-400">
            Delete
          </button>
        </div>
      )}
    </div>
  );
}
