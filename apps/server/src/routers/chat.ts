import { router, protectedProcedure } from '../trpc';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { ChatHistory } from '../db/models/ChatHistory';
import { performRAGQuery, performRAGQueryStream } from '../services/rag-service';
import { MemoryService } from '../services/memory-service';
import { observable } from '@trpc/server/observable';
import { emitChatCompleted } from '../services/websocket';

export const chatRouter = router({
  // Create new chat
  create: protectedProcedure
    .input(z.object({ title: z.string().optional() }))
    .mutation(async ({ input, ctx }) => {
      const chat = await ChatHistory.create({
        userId: ctx.userId,
        title: input.title || 'New Chat',
        messages: [],
        summary: '',
      });

      return {
        id: chat._id.toString(),
        title: chat.title,
        createdAt: chat.createdAt,
      };
    }),

  // List user's chats
  list: protectedProcedure.query(async ({ ctx }) => {
    const chats = await ChatHistory.find({ userId: ctx.userId })
      .sort({ updatedAt: -1 })
      .select('_id title createdAt updatedAt messages summary');

    return chats.map((chat) => ({
      id: chat._id.toString(),
      title: chat.title,
      messageCount: chat.messages.length,
      lastMessage: chat.messages[chat.messages.length - 1]?.content,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
    }));
  }),

  // Get chat by ID
  getById: protectedProcedure.input(z.object({ id: z.string() })).query(async ({ input, ctx }) => {
    const chat = await ChatHistory.findOne({
      _id: input.id,
      userId: ctx.userId,
    });

    if (!chat) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Chat not found',
      });
    }

    return {
      id: chat._id.toString(),
      title: chat.title,
      messages: chat.messages,
      summary: chat.summary,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
    };
  }),

  // Send message (non-streaming)
  sendMessage: protectedProcedure
    .input(
      z.object({
        chatId: z.string(),
        message: z.string().min(1),
        topK: z.number().min(1).max(20).optional().default(5),
        documentIds: z.array(z.string()).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // Optimized: Get context via MemoryService (summary + recent messages)
      let contextData;
      try {
        contextData = await MemoryService.getChatContext(input.chatId, ctx.userId!);
      } catch {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Chat not found',
        });
      }

      const { summary, recentMessages } = contextData;

      // Get RAG response
      const response = await performRAGQuery(
        input.message,
        ctx.userId!,
        input.topK,
        input.documentIds,
        recentMessages,
        summary
      );

      // Prepare messages to save
      const userMsg = {
        role: 'user' as const,
        content: input.message,
        timestamp: new Date(),
      };

      const assistantMsg = {
        role: 'assistant' as const,
        content: response.answer,
        sources: response.sources.map((s) => ({
          documentId: s.metadata?.documentId || 'unknown',
          filename: s.metadata?.filename || 'Unknown file',
          content: s.content || '',
          score: s.score || 0,
        })),
        timestamp: new Date(),
      };

      // Efficient update: push messages without loading full document
      await ChatHistory.updateOne(
        { _id: input.chatId },
        { $push: { messages: { $each: [userMsg, assistantMsg] } } }
      );

      // Update summary in background
      MemoryService.updateChatSummary(input.chatId, ctx.userId!).catch(console.error);

      // Emit WebSocket notification
      emitChatCompleted(ctx.userId!, {
        chatId: input.chatId,
        message: response.answer,
        sourcesCount: response.sources.length,
      });

      return {
        message: response.answer,
        sources: response.sources,
      };
    }),

  // Send message with streaming
  sendMessageStream: protectedProcedure
    .input(
      z.object({
        chatId: z.string(),
        message: z.string().min(1),
        topK: z.number().min(1).max(20).optional().default(5),
        documentIds: z.array(z.string()).optional(),
      })
    )
    .subscription(async ({ input, ctx }) => {
      return observable<{ type: string; data: unknown }>((emit) => {
        (async () => {
          try {
            // Optimized: Get context via MemoryService
            let contextData;
            try {
              contextData = await MemoryService.getChatContext(input.chatId, ctx.userId!);
            } catch {
              emit.error(new TRPCError({ code: 'NOT_FOUND', message: 'Chat not found' }));
              return;
            }

            const { summary, recentMessages } = contextData;

            // Save user message first
            const userMsg = {
              role: 'user' as const,
              content: input.message,
              timestamp: new Date(),
            };
            
            await ChatHistory.updateOne(
              { _id: input.chatId },
              { $push: { messages: userMsg } }
            );

            // Get streaming response
            const { stream, sources } = await performRAGQueryStream(
              input.message,
              ctx.userId!,
              input.topK,
              input.documentIds,
              recentMessages,
              summary
            );

            if (!stream) {
              emit.next({
                type: 'answer',
                data: "I couldn't find any relevant information in your documents.",
              });
              emit.complete();
              return;
            }

            // Send sources first
            emit.next({
              type: 'sources',
              data: sources,
            });

            let fullAnswer = '';

            // Stream chunks
            for await (const chunk of stream) {
              fullAnswer += chunk;
              emit.next({
                type: 'chunk',
                data: chunk,
              });
            }

            // Save complete answer to chat history
            const assistantMsg = {
              role: 'assistant' as const,
              content: fullAnswer,
              sources: sources.map((s) => ({
                documentId: s.metadata?.documentId || 'unknown',
                filename: s.metadata?.filename || 'Unknown file',
                content: s.content || '',
                score: s.score || 0,
              })),
              timestamp: new Date(),
            };

            await ChatHistory.updateOne(
              { _id: input.chatId },
              { $push: { messages: assistantMsg } }
            );

            // Update summary in background
            MemoryService.updateChatSummary(input.chatId, ctx.userId!).catch(console.error);

            emit.next({
              type: 'complete',
              data: { answer: fullAnswer },
            });

            // Emit WebSocket notification
            emitChatCompleted(ctx.userId!, {
              chatId: input.chatId,
              message: fullAnswer,
              sourcesCount: sources.length,
            });

            emit.complete();
          } catch (error) {
            emit.error(error as Error);
          }
        })();
      });
    }),


  // Delete chat
  delete: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const chat = await ChatHistory.findOne({
        _id: input.id,
        userId: ctx.userId,
      });

      if (!chat) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Chat not found',
        });
      }

      await chat.deleteOne();

      return { success: true };
    }),

  // Update chat title
  updateTitle: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        title: z.string().min(1),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const chat = await ChatHistory.findOne({
        _id: input.id,
        userId: ctx.userId,
      });

      if (!chat) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Chat not found',
        });
      }

      chat.title = input.title;
      await chat.save();

      return { success: true };
    }),
});
