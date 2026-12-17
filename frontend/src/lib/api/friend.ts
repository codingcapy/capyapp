import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { ArgumentTypes, client } from "./client";
import { User } from "@server/schemas/users";
import { UserFriend } from "@server/schemas/userfriends";
import { authHeaders } from "../utils";

type CreateFriendArgs = ArgumentTypes<
  typeof client.api.v0.friends.$post
>[0]["json"];

type BlockUserArgs = ArgumentTypes<
  typeof client.api.v0.friends.block.$post
>[0]["json"];

type UnblockUserArgs = ArgumentTypes<
  typeof client.api.v0.friends.unblock.$post
>[0]["json"];

type FriendRequestArgs = ArgumentTypes<
  typeof client.api.v0.friends.accept.$post
>[0]["json"];

export type Friend = Omit<User, "password">;

type SerializeFriend = {
  userId: string;
  username: string;
  email: string;
  profilePic: string | null;
  status: string;
  createdAt: string;
};

type SerializeUserFriend = {
  userFriendId: number;
  userEmail: string;
  friendEmail: string;
  blocked: boolean | null;
  muted: boolean | null;
  status: string;
  createdAt: string;
};

export function mapSerializedFriendToSchema(
  SerializedFriend: SerializeFriend,
): Friend {
  return {
    ...SerializedFriend,
    createdAt: new Date(SerializedFriend.createdAt),
  };
}

export function mapSerializedUserFriendToSchema(
  SerializedUserFriend: SerializeUserFriend,
): UserFriend {
  return {
    ...SerializedUserFriend,
    createdAt: new Date(SerializedUserFriend.createdAt),
  };
}

async function createFriend(args: CreateFriendArgs) {
  const res = await client.api.v0.friends.$post({ json: args }, authHeaders());
  if (!res.ok) {
    let errorMessage =
      "There was an issue creating your friendship :( We'll look into it ASAP!";
    try {
      const errorResponse = await res.json();
      if (
        errorResponse &&
        typeof errorResponse === "object" &&
        "message" in errorResponse
      ) {
        errorMessage = String(errorResponse.message);
      }
    } catch (error) {
      console.error("Failed to parse error response:", error);
    }
    throw new Error(errorMessage);
  }
  const result = await res.json();
  return {
    userEmail: result.user.userEmail,
    friendId: result.friendId as string,
    status: result.status,
  };
}

export const useCreateFriendMutation = (
  onError?: (message: string) => void,
) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createFriend,
    onSettled: (args) => {
      if (!args) return;
      queryClient.invalidateQueries({ queryKey: ["friends"] });
      queryClient.invalidateQueries({ queryKey: ["userfriends"] });
      queryClient.invalidateQueries({ queryKey: ["friendrequests"] });
    },
    onError: (error) => {
      if (onError) {
        onError(error.message);
      }
    },
  });
};

async function getFriendsByEmail(email: string) {
  const res = await client.api.v0.friends[":userEmail"].$get(
    { param: { userEmail: email.toString() } },
    authHeaders(),
  );

  if (!res.ok) {
    throw new Error("Error getting friends by userEmail");
  }
  const { friends } = await res.json();
  return friends.map((friend) => mapSerializedFriendToSchema(friend));
}

export const getFriendsByEmailQueryOptions = (args: string) =>
  queryOptions({
    queryKey: ["friends", args],
    queryFn: () => getFriendsByEmail(args),
  });

async function blockUser(args: BlockUserArgs) {
  const res = await client.api.v0.friends.block.$post(
    { json: args },
    authHeaders(),
  );
  if (!res.ok) {
    throw new Error("Error updating user.");
  }
  const { newUser } = await res.json();
  console.log(newUser);
  return mapSerializedUserFriendToSchema(newUser);
}

export const useBlockUserMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: blockUser,
    onSettled: (newUserFriend) => {
      if (!newUserFriend) return;
      queryClient.invalidateQueries({
        queryKey: ["userfriends", newUserFriend.userEmail],
      });
      queryClient.invalidateQueries({ queryKey: ["friends"] });
      queryClient.invalidateQueries({ queryKey: ["blocked"] });
      queryClient.invalidateQueries({ queryKey: ["friendrequests"] });
    },
  });
};

async function unblockUser(args: UnblockUserArgs) {
  const res = await client.api.v0.friends.unblock.$post(
    { json: args },
    authHeaders(),
  );
  if (!res.ok) {
    throw new Error("Error updating user.");
  }
  const { newUser } = await res.json();
  console.log(newUser);
  return mapSerializedUserFriendToSchema(newUser);
}

export const useUnblockUserMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: unblockUser,
    onSettled: (newUserFriend) => {
      if (!newUserFriend) return;
      queryClient.invalidateQueries({
        queryKey: ["userfriends", newUserFriend.userEmail],
      });
      queryClient.invalidateQueries({ queryKey: ["friends"] });
      queryClient.invalidateQueries({ queryKey: ["blocked"] });
      queryClient.invalidateQueries({ queryKey: ["friendrequests"] });
    },
  });
};

async function getUserFriendsByEmail(email: string) {
  const res = await client.api.v0.friends.userfriends[":userEmail"].$get(
    { param: { userEmail: email.toString() } },
    authHeaders(),
  );

  if (!res.ok) {
    throw new Error("Error getting friends by userEmail");
  }
  const { userFriends } = await res.json();
  return userFriends.map((userFriend) =>
    mapSerializedUserFriendToSchema(userFriend),
  );
}

export const getUserFriendsByEmailQueryOptions = (args: string) =>
  queryOptions({
    queryKey: ["userfriends", args],
    queryFn: () => getUserFriendsByEmail(args),
  });

async function acceptFriendRequest(args: FriendRequestArgs) {
  const res = await client.api.v0.friends.accept.$post(
    { json: args },
    authHeaders(),
  );
  if (!res.ok) {
    throw new Error("Error accepting friend request.");
  }
  const { friendId } = await res.json();
  return { friendId };
}

export const useAcceptFriendRequestMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: acceptFriendRequest,
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["friends"] });
      queryClient.invalidateQueries({ queryKey: ["friendrequests"] });
      queryClient.invalidateQueries({ queryKey: ["userfriends"] });
    },
  });
};

async function denyFriendRequest(args: FriendRequestArgs) {
  const res = await client.api.v0.friends.deny.$post(
    { json: args },
    authHeaders(),
  );
  if (!res.ok) {
    throw new Error("Error denying friend request.");
  }
  return await res.json();
}

export const useDenyFriendRequestMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: denyFriendRequest,
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["friendrequests"] });
    },
  });
};

async function getFriendRequestsByEmail(email: string) {
  const res = await client.api.v0.friends.requests[":userEmail"].$get(
    { param: { userEmail: email } },
    authHeaders(),
  );
  if (!res.ok) {
    throw new Error("Error getting friend requests");
  }
  const { requests } = await res.json();
  return requests.map((r) => mapSerializedFriendToSchema(r));
}

export const getFriendRequestsByEmailQueryOptions = (args: string) =>
  queryOptions({
    queryKey: ["friendrequests", args],
    queryFn: () => getFriendRequestsByEmail(args),
    enabled: !!args,
  });

async function getBlockedByEmail(email: string) {
  const res = await client.api.v0.friends.blocked[":userEmail"].$get(
    { param: { userEmail: email } },
    authHeaders(),
  );
  if (!res.ok) {
    throw new Error("Error getting blocked users");
  }
  const { blocked } = await res.json();
  return blocked.map((b) => mapSerializedFriendToSchema(b));
}

export const getBlockedByEmailQueryOptions = (args: string) =>
  queryOptions({
    queryKey: ["blocked", args],
    queryFn: () => getBlockedByEmail(args),
    enabled: !!args,
  });
